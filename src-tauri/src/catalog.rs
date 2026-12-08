//! The Pi package catalog.
//!
//! Pi's gallery at pi.dev lists npm packages tagged with the `pi-package` keyword (see Pi's
//! `docs/packages.md`). pi.dev sits behind a browser challenge that rejects non-browser clients,
//! so the catalog reads the same packages from the public npm registry search API instead.

use std::time::Duration;

use reqwest::{Client, Url, header};
use semver::Version;
use serde_json::Value;

use crate::{
    error::{AppError, AppResult},
    models::{PackageCatalogItem, PackageCatalogPage, PackageCatalogQuery},
};

const SEARCH_URL: &str = "https://registry.npmjs.org/-/v1/search";
const CATALOG_KEYWORD: &str = "pi-package";
const CATALOG_PAGE_SIZE: usize = 50;
const MAX_CATALOG_BYTES: usize = 2 * 1024 * 1024;
const MAX_CATALOG_PAGE: usize = 1_000;
const MAX_QUERY_BYTES: usize = 200;
const PACKAGE_TYPES: [&str; 4] = ["extension", "skill", "theme", "prompt"];
/// Pi's abbreviated npm metadata (about 110 KB): dist-tags and the version list.
const PI_PACKUMENT_URL: &str = "https://registry.npmjs.org/@earendil-works%2fpi-coding-agent";
const MAX_PACKUMENT_BYTES: usize = 1024 * 1024;

/// Pi CLI releases published on npm.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct PiReleases {
    /// npm's `latest` tag.
    pub latest: Option<Version>,
    pub versions: Vec<Version>,
}

pub struct PackageCatalog {
    client: Option<Client>,
}

impl PackageCatalog {
    pub fn new() -> Self {
        let client = Client::builder()
            .connect_timeout(Duration::from_secs(8))
            .redirect(reqwest::redirect::Policy::custom(|attempt| {
                if attempt.previous().len() >= 3 {
                    return attempt.error("too many package catalog redirects");
                }
                let next = attempt.url();
                if next.scheme() == "https" && next.host_str() == Some("registry.npmjs.org") {
                    attempt.follow()
                } else {
                    attempt.error("package catalog redirect left the allowed origin")
                }
            }))
            .user_agent("Pi-Desktop package-catalog")
            .build()
            .ok();
        Self { client }
    }

    pub async fn browse(&self, query: PackageCatalogQuery) -> AppResult<PackageCatalogPage> {
        let query = ValidatedQuery::try_from(query)?;
        let client = self.client.as_ref().ok_or_else(|| {
            AppError::Message("The package catalog HTTP client could not be initialized".into())
        })?;
        let url = Url::parse_with_params(
            SEARCH_URL,
            [
                ("text", query.search_text()),
                ("size", CATALOG_PAGE_SIZE.to_string()),
                ("from", query.offset().to_string()),
            ],
        )
        .map_err(|_| AppError::Message("The package catalog URL could not be built".into()))?;

        let mut response = client
            .get(url)
            .header(header::ACCEPT, "application/json")
            .timeout(Duration::from_secs(20))
            .send()
            .await
            .map_err(|error| catalog_error("could not be reached", &error))?;
        if !response.status().is_success() {
            return Err(AppError::Message(format!(
                "The npm registry returned HTTP {} for the Pi package catalog. Try again later.",
                response.status().as_u16()
            )));
        }
        if response
            .content_length()
            .is_some_and(|length| length > u64::try_from(MAX_CATALOG_BYTES).unwrap_or(u64::MAX))
        {
            return Err(AppError::Message(
                "The Pi package catalog response exceeded the 2 MiB safety limit".into(),
            ));
        }
        if !response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.starts_with("application/json"))
        {
            return Err(AppError::Message(
                "The Pi package catalog returned an unsupported response format".into(),
            ));
        }

        let mut body = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|error| catalog_error("response was interrupted", &error))?
        {
            if body.len().saturating_add(chunk.len()) > MAX_CATALOG_BYTES {
                return Err(AppError::Message(
                    "The Pi package catalog response exceeded the 2 MiB safety limit".into(),
                ));
            }
            body.extend_from_slice(&chunk);
        }
        let json = String::from_utf8(body).map_err(|_| {
            AppError::Message("The Pi package catalog returned invalid UTF-8".into())
        })?;
        parse_search_page(&json, query.page)
    }
}

impl PackageCatalog {
    /// Reads Pi's published versions from npm. Runs only when the user checks for updates.
    pub async fn pi_releases(&self) -> AppResult<PiReleases> {
        let client = self.client.as_ref().ok_or_else(|| {
            AppError::Message("The update check HTTP client could not be initialized".into())
        })?;
        let unreachable = |error: reqwest::Error| {
            let detail = if error.is_timeout() {
                "the request timed out"
            } else if error.is_connect() {
                "check the network connection"
            } else {
                "try again later"
            };
            AppError::Message(format!("Could not check npm for Pi updates; {detail}."))
        };
        let mut response = client
            .get(PI_PACKUMENT_URL)
            .header(header::ACCEPT, "application/vnd.npm.install-v1+json")
            .timeout(Duration::from_secs(20))
            .send()
            .await
            .map_err(unreachable)?;
        if !response.status().is_success() {
            return Err(AppError::Message(format!(
                "The npm registry returned HTTP {} for Pi's releases. Try again later.",
                response.status().as_u16()
            )));
        }
        let too_large =
            || AppError::Message("Pi's release list exceeded the 1 MiB safety limit".into());
        if response
            .content_length()
            .is_some_and(|length| length > u64::try_from(MAX_PACKUMENT_BYTES).unwrap_or(u64::MAX))
        {
            return Err(too_large());
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(unreachable)? {
            if body.len().saturating_add(chunk.len()) > MAX_PACKUMENT_BYTES {
                return Err(too_large());
            }
            body.extend_from_slice(&chunk);
        }
        parse_pi_releases(&body)
    }
}

/// Parses npm package metadata, skipping versions that are not valid semver.
pub fn parse_pi_releases(body: &[u8]) -> AppResult<PiReleases> {
    let value = serde_json::from_slice::<Value>(body)
        .map_err(|_| AppError::Message("npm returned unreadable release data for Pi".into()))?;
    let latest = value
        .pointer("/dist-tags/latest")
        .and_then(Value::as_str)
        .and_then(|version| Version::parse(version).ok());
    let mut versions = value
        .get("versions")
        .and_then(Value::as_object)
        .map(|versions| {
            versions
                .keys()
                .filter_map(|version| Version::parse(version).ok())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    versions.sort();
    Ok(PiReleases { latest, versions })
}

struct ValidatedQuery {
    name: String,
    package_type: String,
    page: usize,
}

impl ValidatedQuery {
    /// npm search text: the gallery keyword, an optional type keyword, then free-text terms,
    /// which rank results rather than filter them.
    fn search_text(&self) -> String {
        let mut text = format!("keywords:{CATALOG_KEYWORD}");
        if !self.package_type.is_empty() {
            text.push_str(" keywords:");
            text.push_str(&self.package_type);
        }
        if !self.name.is_empty() {
            text.push(' ');
            text.push_str(&self.name);
        }
        text
    }

    fn offset(&self) -> usize {
        (self.page - 1).saturating_mul(CATALOG_PAGE_SIZE)
    }
}

impl TryFrom<PackageCatalogQuery> for ValidatedQuery {
    type Error = AppError;

    fn try_from(value: PackageCatalogQuery) -> Result<Self, Self::Error> {
        let name = value.name.unwrap_or_default().trim().to_owned();
        if name.len() > MAX_QUERY_BYTES || name.chars().any(char::is_control) {
            return Err(AppError::Message(
                "Package catalog searches must be 200 characters or fewer and contain no control characters"
                    .into(),
            ));
        }
        let package_type = value.package_type.unwrap_or_default();
        if !package_type.is_empty() && !PACKAGE_TYPES.contains(&package_type.as_str()) {
            return Err(AppError::Message(
                "Unsupported package catalog type filter".into(),
            ));
        }
        let page = value.page.unwrap_or(1);
        if !(1..=MAX_CATALOG_PAGE).contains(&page) {
            return Err(AppError::Message(
                "Package catalog page is outside the supported range".into(),
            ));
        }
        Ok(Self {
            name,
            package_type,
            page,
        })
    }
}

fn catalog_error(context: &str, error: &reqwest::Error) -> AppError {
    let detail = if error.is_timeout() {
        "the request timed out"
    } else if error.is_connect() {
        "check the network connection"
    } else {
        "try again later"
    };
    AppError::Message(format!(
        "The Pi package catalog {context}; {detail}, or open pi.dev/packages in a browser."
    ))
}

/// Parses one npm search response. Entries are untrusted: anything malformed is skipped,
/// but a response without the search shape is reported as incompatible.
fn parse_search_page(json: &str, page: usize) -> AppResult<PackageCatalogPage> {
    let document: Value = serde_json::from_str(json).map_err(|_| compatibility_error())?;
    let total = document
        .get("total")
        .and_then(Value::as_u64)
        .and_then(|value| usize::try_from(value).ok())
        .ok_or_else(compatibility_error)?;
    let objects = document
        .get("objects")
        .and_then(Value::as_array)
        .ok_or_else(compatibility_error)?;

    let items = objects
        .iter()
        .filter_map(parse_search_object)
        .take(CATALOG_PAGE_SIZE)
        .collect::<Vec<_>>();
    let page_count = total.div_ceil(CATALOG_PAGE_SIZE).min(MAX_CATALOG_PAGE);
    let from = if items.is_empty() {
        0
    } else {
        (page - 1)
            .saturating_mul(CATALOG_PAGE_SIZE)
            .saturating_add(1)
    };
    let to = if items.is_empty() {
        0
    } else {
        from.saturating_add(items.len() - 1)
    };
    Ok(PackageCatalogPage {
        items,
        page,
        page_count,
        total,
        from,
        to,
    })
}

fn parse_search_object(object: &Value) -> Option<PackageCatalogItem> {
    let package = object.get("package")?;
    let name = package.get("name")?.as_str()?.to_owned();
    if !valid_package_name(&name) {
        return None;
    }
    let keywords = package
        .get("keywords")
        .and_then(Value::as_array)
        .map(|values| {
            values
                .iter()
                .filter_map(Value::as_str)
                .take(64)
                .map(str::to_ascii_lowercase)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let published = text(package.get("date"));
    Some(PackageCatalogItem {
        npm_url: format!("https://www.npmjs.com/package/{name}"),
        detail_url: format!("https://pi.dev/packages/{name}"),
        description: bounded_text(text(package.get("description")), 2_000),
        author: bounded_text(&package_author(package), 256),
        downloads: object
            .get("downloads")
            .and_then(|downloads| downloads.get("monthly"))
            .and_then(Value::as_u64)
            .unwrap_or_default(),
        published: bounded_text(published.get(..10).unwrap_or(published), 64),
        types: package_types(&keywords),
        repository_url: package
            .get("links")
            .and_then(|links| links.get("repository"))
            .and_then(Value::as_str)
            .and_then(normalize_repository_url),
        name,
    })
}

/// The package author, else its first maintainer. The publisher is often a CI identity
/// such as "GitHub Actions", so it is only a last resort.
fn text(value: Option<&Value>) -> &str {
    value.and_then(Value::as_str).unwrap_or_default().trim()
}

fn package_author(package: &Value) -> String {
    let author = package
        .get("author")
        .and_then(|author| author.get("name"))
        .and_then(Value::as_str);
    let maintainer = package
        .get("maintainers")
        .and_then(Value::as_array)
        .and_then(|maintainers| maintainers.first())
        .and_then(|maintainer| maintainer.get("username"))
        .and_then(Value::as_str);
    let publisher = package
        .get("publisher")
        .and_then(|publisher| publisher.get("username"))
        .and_then(Value::as_str);
    author
        .or(maintainer)
        .or(publisher)
        .unwrap_or_default()
        .trim()
        .to_owned()
}

/// Best-effort resource types from conventional keywords; npm search does not expose the
/// package's `pi` manifest.
fn package_types(keywords: &[String]) -> Vec<String> {
    PACKAGE_TYPES
        .iter()
        .filter(|kind| {
            keywords.iter().any(|keyword| {
                keyword == *kind
                    || keyword.strip_prefix("pi-") == Some(kind)
                    || keyword.strip_prefix("agent-") == Some(kind)
                    || keyword.strip_suffix('s') == Some(kind)
                    || (**kind == "prompt" && keyword == "prompt-template")
            })
        })
        .map(|kind| (*kind).to_owned())
        .collect()
}

/// Only plain https GitHub and GitLab repository pages are linked.
fn normalize_repository_url(value: &str) -> Option<String> {
    let value = value.trim();
    let value = value.strip_prefix("git+").unwrap_or(value);
    let value = value.strip_suffix(".git").unwrap_or(value);
    let url = Url::parse(value).ok()?;
    let host = url.host_str()?;
    (url.scheme() == "https" && matches!(host, "github.com" | "gitlab.com"))
        .then(|| url.as_str().trim_end_matches('/').to_owned())
}

fn valid_package_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 214
        && name
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || "@/._-".contains(character))
}

fn bounded_text(value: &str, limit: usize) -> String {
    if value.len() <= limit {
        return value.to_owned();
    }
    let mut boundary = limit;
    while !value.is_char_boundary(boundary) {
        boundary -= 1;
    }
    format!("{}…", &value[..boundary])
}

fn compatibility_error() -> AppError {
    AppError::Message(
        "The npm registry returned an unexpected package catalog response. Try again later or open pi.dev/packages in a browser."
            .into(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_pi_releases_and_skips_invalid_versions() {
        let body = br#"{"dist-tags":{"latest":"1.8.0"},"versions":{"0.80.10":{},"0.80.9":{},"nope":{},"1.8.0":{}}}"#;
        let releases = parse_pi_releases(body).expect("parses");
        assert_eq!(releases.latest, Some(Version::new(1, 8, 0)));
        assert_eq!(
            releases.versions,
            vec![
                Version::new(0, 80, 9),
                Version::new(0, 80, 10),
                Version::new(1, 8, 0)
            ]
        );
        assert!(parse_pi_releases(b"<html>").is_err());
        assert_eq!(
            parse_pi_releases(b"{}").expect("empty"),
            PiReleases::default()
        );
    }

    fn query(
        name: Option<&str>,
        package_type: Option<&str>,
        page: Option<usize>,
    ) -> PackageCatalogQuery {
        PackageCatalogQuery {
            name: name.map(str::to_owned),
            package_type: package_type.map(str::to_owned),
            page,
        }
    }

    #[test]
    fn parses_npm_search_results() {
        let json = r#"{
          "total": 120,
          "objects": [
            {
              "downloads": { "monthly": 1234, "weekly": 300 },
              "package": {
                "name": "@scope/agents",
                "description": "Agent helpers & tools",
                "keywords": ["pi-package", "pi-extension", "agent-skill"],
                "date": "2026-12-07T15:07:07.775Z",
                "author": { "name": "Alice" },
                "publisher": { "username": "GitHub Actions" },
                "maintainers": [{ "username": "alice" }],
                "links": { "repository": "git+https://github.com/alice/agents.git" }
              }
            },
            {
              "package": {
                "name": "pi-theme",
                "keywords": ["pi-package", "theme"],
                "publisher": { "username": "GitHub Actions" },
                "maintainers": [{ "username": "bob" }],
                "links": { "repository": "git+ssh://git@example.com/bob/theme.git" }
              }
            }
          ]
        }"#;
        let page = parse_search_page(json, 3).expect("fixture should parse");
        assert_eq!(page.total, 120);
        assert_eq!(page.page_count, 3);
        assert_eq!(page.page, 3);
        assert_eq!(page.from, 101);
        assert_eq!(page.to, 102);
        let first = &page.items[0];
        assert_eq!(first.name, "@scope/agents");
        assert_eq!(first.description, "Agent helpers & tools");
        assert_eq!(first.author, "Alice");
        assert_eq!(first.downloads, 1234);
        assert_eq!(first.published, "2026-12-07");
        assert_eq!(first.types, ["extension", "skill"]);
        assert_eq!(
            first.repository_url.as_deref(),
            Some("https://github.com/alice/agents")
        );
        assert_eq!(first.npm_url, "https://www.npmjs.com/package/@scope/agents");
        assert_eq!(first.detail_url, "https://pi.dev/packages/@scope/agents");
        let second = &page.items[1];
        assert_eq!(second.author, "bob");
        assert_eq!(second.downloads, 0);
        assert_eq!(second.types, ["theme"]);
        assert_eq!(second.repository_url, None);
    }

    #[test]
    fn skips_invalid_entries_and_rejects_unknown_shapes() {
        let page = parse_search_page(
            r#"{"total": 2, "objects": [{"package": {"name": "bad name!"}}, {"nope": 1}]}"#,
            1,
        )
        .expect("tolerant parse");
        assert!(page.items.is_empty());
        let empty = parse_search_page(r#"{"total": 0, "objects": []}"#, 1).expect("empty search");
        assert_eq!(empty.total, 0);
        assert_eq!(empty.from, 0);
        assert!(parse_search_page(r#"{"changed": true}"#, 1).is_err());
        assert!(parse_search_page("<html>blocked</html>", 1).is_err());
    }

    #[test]
    fn builds_keyword_search_parameters() {
        let validated =
            ValidatedQuery::try_from(query(Some(" subagent "), Some("extension"), Some(3)))
                .expect("valid query");
        assert_eq!(
            validated.search_text(),
            "keywords:pi-package keywords:extension subagent"
        );
        assert_eq!(validated.offset(), 100);
        let plain = ValidatedQuery::try_from(query(None, None, None)).expect("valid query");
        assert_eq!(plain.search_text(), "keywords:pi-package");
        assert_eq!(plain.offset(), 0);
    }

    #[test]
    fn caps_page_count_to_the_supported_range() {
        let page = parse_search_page(r#"{"total": 10000000, "objects": []}"#, 1).expect("parse");
        assert_eq!(page.page_count, MAX_CATALOG_PAGE);
    }

    #[test]
    fn validates_catalog_queries() {
        assert!(ValidatedQuery::try_from(query(None, Some("bundle"), None)).is_err());
        assert!(ValidatedQuery::try_from(query(Some("bad\nquery"), None, None)).is_err());
        assert!(ValidatedQuery::try_from(query(None, None, Some(0))).is_err());
    }

    /// Talks to the real npm registry, so it only runs on request:
    /// `cargo test --lib --no-default-features catalog -- --ignored`.
    #[tokio::test]
    #[ignore = "requires network access to registry.npmjs.org"]
    async fn browses_the_live_registry() {
        let catalog = PackageCatalog::new();
        let page = catalog
            .browse(query(None, Some("extension"), Some(2)))
            .await
            .expect("live catalog page");
        assert!(page.total > 0);
        assert_eq!(page.page, 2);
        assert!(!page.items.is_empty());
        assert_eq!(page.from, 51);
    }
}
