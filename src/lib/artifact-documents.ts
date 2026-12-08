import type { ArtifactKind } from "@/lib/artifacts";

/**
 * Builds the self-contained documents served to the sandboxed preview frame. The frame's CSP is
 * set by Rust; these documents only shape the content. SVG is shown through `<img>`, which never
 * runs SVG scripts. Mermaid renders inside the frame with the bundled runtime and posts the
 * resulting SVG back to the parent for save/open.
 */

export const SANDBOX_PERMISSIONS = "allow-scripts";
export const MERMAID_MESSAGE = "pi-artifact:mermaid";

export interface StagedDocument {
  content: string;
  allowScripts: boolean;
  scriptSrc: string | null;
}

const LINE_SEPARATOR = new RegExp(String.fromCharCode(0x2028), "g");
const PARAGRAPH_SEPARATOR = new RegExp(String.fromCharCode(0x2029), "g");

function scriptJson(value: unknown) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(LINE_SEPARATOR, "\\" + "u2028")
    .replace(PARAGRAPH_SEPARATOR, "\\" + "u2029");
}

const FRAME_STYLE = (dark: boolean) =>
  `html,body{margin:0;min-height:100%;background:${dark ? "#0d0e0e" : "#ffffff"};color:${
    dark ? "#e7e7e2" : "#242220"
  };font-family:"Cascadia Mono",Consolas,monospace;font-size:12px}`;

export function withSvgNamespace(svg: string) {
  return /<svg\b[^>]*\sxmlns\s*=/.test(svg)
    ? svg
    : svg.replace(/<svg\b/, '<svg xmlns="http://www.w3.org/2000/svg"');
}

export function svgDocument(svg: string, dark: boolean) {
  const source = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(withSvgNamespace(svg))}`;
  return `<!doctype html><html><head><meta charset="utf-8"><style>${FRAME_STYLE(
    dark,
  )}body{display:flex;min-height:100vh;align-items:center;justify-content:center;background:#fff}img{max-width:100%;max-height:100vh}</style></head><body><img alt="SVG preview" src="${source}"></body></html>`;
}

export function htmlDocument(html: string) {
  if (/<html[\s>]/i.test(html) || /<!doctype/i.test(html)) return html;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>${html}</body></html>`;
}

export function mermaidDocument(source: string, dark: boolean, runtimeUrl: string) {
  return `<!doctype html><html><head><meta charset="utf-8"><style>${FRAME_STYLE(
    dark,
  )}body{padding:16px}#diagram{display:flex;justify-content:center}#diagram svg{max-width:100%;height:auto}#error{white-space:pre-wrap;color:${
    dark ? "#dc746e" : "#b94b45"
  }}</style></head><body><div id="diagram"></div><pre id="error"></pre><script src="${runtimeUrl}"></script><script>
(function(){
  var source = ${scriptJson(source)};
  function send(payload){ try { parent.postMessage(Object.assign({ type: ${scriptJson(MERMAID_MESSAGE)} }, payload), "*"); } catch (e) {} }
  if (!window.mermaid) { document.getElementById("error").textContent = "Mermaid runtime failed to load."; send({ error: "runtime" }); return; }
  window.mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: ${scriptJson(
    dark ? "dark" : "default",
  )} });
  window.mermaid.render("pi-diagram", source).then(function(result){
    document.getElementById("diagram").innerHTML = result.svg;
    send({ svg: result.svg });
  }).catch(function(error){
    document.getElementById("error").textContent = String(error && error.message || error);
    send({ error: String(error && error.message || error) });
  });
})();
</script></body></html>`;
}

export function buildPreviewDocument(
  kind: ArtifactKind,
  content: string,
  options: { dark: boolean; mermaidUrl: string },
): StagedDocument | null {
  if (kind === "html")
    return { content: htmlDocument(content), allowScripts: true, scriptSrc: null };
  if (kind === "svg")
    return { content: svgDocument(content, options.dark), allowScripts: false, scriptSrc: null };
  if (kind === "mermaid")
    return {
      content: mermaidDocument(content, options.dark, options.mermaidUrl),
      allowScripts: true,
      scriptSrc: options.mermaidUrl,
    };
  return null;
}
