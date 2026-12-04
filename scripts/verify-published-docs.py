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
        self.assets = set()
        self.feed(body)

    def handle_starttag(self, tag, attributes):
        attrs = dict(attributes)
        if tag == "html":
            self.language = attrs.get("lang", "")
        if tag == "a" and attrs.get("href"):
            self.links.add(attrs["href"])
        if tag == "link" and attrs.get("rel") == "stylesheet" and attrs.get("href"):
            self.assets.add(attrs["href"])
        if tag == "script" and attrs.get("type") == "module" and attrs.get("src"):
            self.assets.add(attrs["src"])


def verify(site):
    assets = set()
    base = urlsplit(site)
    for language, prefix in (("en", ""), ("zh", "zh/")):
        home = urljoin(site, prefix)
        overview = urljoin(home, "overview.html")
        destinations = {
            urljoin(home, route)
            for route in ("guide/using-dev-agent.html", "operations/deploy.html", "development/")
        }
        required_links = {home: destinations | {overview}, overview: destinations}
        for location in (home, overview, *sorted(destinations)):
            with urlopen(location, timeout=10) as response:
                page = Page(response.read().decode())
            if page.language.split("-")[0] != language:
                raise ValueError(f"{location}: expected language {language}, got {page.language!r}")
            links = {urljoin(location, href) for href in page.links}
            required = required_links.get(location, set())
            normalized_links = {urlsplit(link).path.removesuffix(".html").rstrip("/") for link in links}
            missing = [link for link in required if urlsplit(link).path.removesuffix(".html").rstrip("/") not in normalized_links]
            if missing:
                raise ValueError(f"{location}: missing navigation {missing}")
            assets.update(urljoin(location, asset) for asset in page.assets)

    if not assets:
        raise ValueError("No stylesheet or module assets found")
    for asset in sorted(assets):
        location = urlsplit(asset)
        if location.netloc != base.netloc or not location.path.startswith(base.path):
            raise ValueError(f"Asset outside the Pages base path: {asset}")
        with urlopen(asset, timeout=10) as response:
            if not response.read(1):
                raise ValueError(f"Empty stylesheet or module: {asset}")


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
