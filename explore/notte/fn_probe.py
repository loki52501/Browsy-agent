from notte_sdk import NotteClient


def run(url: str = "https://example.com"):
    """Open a page in a short Notte session with proxies off and return its title.

    Args:
        url: The page to open.
    """
    client = NotteClient()
    with client.Session(proxies=False, idle_timeout_minutes=1, max_duration_minutes=3) as session:
        session.execute(type="goto", url=url)
        md = session.scrape()
    text = str(md)
    return {"url": url, "chars": len(text), "head": text[:120]}
