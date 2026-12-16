/** The product name: "RSS" in burgundy red and "Listener" in slate, with no space between. */
export function Wordmark() {
  return (
    <span className="wordmark" aria-label="RSSListener">
      <span className="wordmark-rss" aria-hidden="true">
        RSS
      </span>
      <span className="wordmark-listener" aria-hidden="true">
        Listener
      </span>
    </span>
  );
}
