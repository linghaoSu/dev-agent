import sys
import time
from html.parser import HTMLParser
from urllib.parse import urljoin, urlsplit
from urllib.request import urlopen


class Page(HTMLParser):
    def __init__(self, body):
        super().__init__()
        self.language = ""
        self.links = set()
        self.assets = {}
        self.content_depth = 0
        self.feed(body)

    def handle_starttag(self, tag, attributes):
        attrs = dict(attributes)
        if tag == "html":
            self.language = attrs.get("lang", "")
        if tag == "div":
            if self.content_depth or {"VPHome", "vp-doc", "ca-landing"}.intersection(attrs.get("class", "").split()):
                self.content_depth += 1
        if self.content_depth and tag == "a" and attrs.get("href"):
            self.links.add(attrs["href"])
        if tag == "link" and "stylesheet" in attrs.get("rel", "").split() and attrs.get("href"):
            self.assets[attrs["href"]] = "stylesheet"
        if tag == "script" and attrs.get("type") == "module" and attrs.get("src"):
            self.assets[attrs["src"]] = "module"

    def handle_endtag(self, tag):
        if tag == "div" and self.content_depth:
            self.content_depth -= 1


def identity(url):
    parsed = urlsplit(url)
    return parsed.scheme, parsed.netloc, parsed.path.removesuffix(".html").rstrip("/")


def verify(site):
    assets = {}
    base = urlsplit(site)
    for language, prefix in (("en", ""), ("zh", "zh/")):
        home = urljoin(site, prefix)
        overview = urljoin(home, "overview.html")
        destinations = {
            urljoin(home, route)
            for route in ("guide/getting-started.html", "operations/deploy.html", "development/")
        }
        connect = urljoin(home, "guide/connect-repository.html")
        example = urljoin(home, "guide/onboarding.html")
        required_links = {
            home: destinations | {overview},
            overview: destinations,
            connect: {example},
            example: {connect, urljoin(home, "guide/credentials.html")},
        }
        for location in (*required_links, *sorted(destinations)):
            with urlopen(location, timeout=10) as response:
                if identity(response.geturl()) != identity(location):
                    raise ValueError(f"{location}: redirected outside its expected route")
                page = Page(response.read().decode())
            if page.language.split("-")[0] != language:
                raise ValueError(f"{location}: expected language {language}, got {page.language!r}")
            links = {urljoin(location, href) for href in page.links}
            required = required_links.get(location, set())
            normalized_links = {identity(link) for link in links}
            missing = sorted(link for link in required if identity(link) not in normalized_links)
            if missing:
                raise ValueError(f"{location}: missing navigation {missing}")
            assets.update((urljoin(location, asset), kind) for asset, kind in page.assets.items())

    content_types = {"stylesheet": {"text/css"}, "module": {"text/javascript", "application/javascript"}}
    if set(assets.values()) != set(content_types):
        raise ValueError("Expected both stylesheet and module assets")
    for asset, kind in sorted(assets.items()):
        location = urlsplit(asset)
        if (location.scheme, location.netloc) != (base.scheme, base.netloc) or not location.path.startswith(base.path):
            raise ValueError(f"Asset outside the Pages base path: {asset}")
        with urlopen(asset, timeout=10) as response:
            content_type = response.headers.get_content_type()
            if response.geturl() != asset or content_type not in content_types[kind] or not response.read(1):
                raise ValueError(f"{asset}: expected a nonempty {kind} at this URL, got {content_type}")


if __name__ == "__main__":
    url = sys.argv[1].rstrip("/") + "/"
    for attempt in range(5):
        try:
            verify(url)
            break
        except (ValueError, OSError) as error:
            if attempt == 4:
                raise SystemExit(str(error)) from error
            print(f"Waiting for the current publication: {error}", flush=True)
            time.sleep(5)
