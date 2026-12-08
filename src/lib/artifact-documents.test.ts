import {
  buildPreviewDocument,
  htmlDocument,
  mermaidDocument,
  svgDocument,
  withSvgNamespace,
} from "@/lib/artifact-documents";

const runtime = "http://tauri.localhost/assets/mermaid.tiny.js";

describe("preview documents", () => {
  it("allows inline scripts for HTML but never an external script source", () => {
    const staged = buildPreviewDocument("html", "<p>hi</p>", { dark: false, mermaidUrl: runtime });
    expect(staged).toMatchObject({ allowScripts: true, scriptSrc: null });
    expect(staged?.content).toContain("<body><p>hi</p></body>");
    expect(htmlDocument("<!doctype html><html></html>")).toBe("<!doctype html><html></html>");
  });

  it("renders SVG through an image so SVG scripts never run", () => {
    const staged = buildPreviewDocument("svg", "<svg><script>alert(1)</script></svg>", {
      dark: false,
      mermaidUrl: runtime,
    });
    expect(staged).toMatchObject({ allowScripts: false, scriptSrc: null });
    expect(staged?.content).toContain('<img alt="SVG preview" src="data:image/svg+xml');
    expect(staged?.content).not.toContain("<script>");
    expect(withSvgNamespace("<svg>")).toBe('<svg xmlns="http://www.w3.org/2000/svg">');
    expect(svgDocument('<svg xmlns="http://www.w3.org/2000/svg"/>', true)).toContain("<img");
  });

  it("limits Mermaid to the bundled runtime and keeps source inert", () => {
    const staged = buildPreviewDocument("mermaid", "graph TD\nA-->B", {
      dark: true,
      mermaidUrl: runtime,
    });
    expect(staged).toMatchObject({ allowScripts: true, scriptSrc: runtime });
    const hostile = mermaidDocument(
      "graph TD\nA[</script><script>alert(1)</script>]",
      false,
      runtime,
    );
    expect(hostile.match(/<\/script>/g)).toHaveLength(2);
    expect(hostile).toContain("\\u003c/script>");
    expect(hostile).toContain('securityLevel: "strict"');
  });

  it("does not stage Markdown, which renders through the safe Markdown component", () => {
    expect(
      buildPreviewDocument("markdown", "# hi", { dark: false, mermaidUrl: runtime }),
    ).toBeNull();
  });
});
