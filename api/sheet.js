// Fetches a Google Sheet as CSV for the app (server-side, so the browser never hits Google's CORS rules).
// Only Google Sheets links are accepted, and the Google URL is rebuilt from the sheet ID: this is not an open proxy.
module.exports = async (req, res) => {
  const link = String(req.query.url || '');
  const pub = link.match(/\/spreadsheets\/d\/e\/([a-zA-Z0-9_-]{20,})/);
  const doc = link.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]{20,})/);
  const gid = (link.match(/[#&?]gid=(\d+)/) || [])[1];
  if (!pub && !doc) return res.status(400).send('That does not look like a Google Sheets link.');
  const url = pub
    ? `https://docs.google.com/spreadsheets/d/e/${pub[1]}/pub?output=csv${gid ? '&gid=' + gid : ''}`
    : `https://docs.google.com/spreadsheets/d/${doc[1]}/export?format=csv${gid ? '&gid=' + gid : ''}`;
  try {
    const r = await fetch(url, { redirect: 'follow' });
    const text = await r.text();
    if (!r.ok || /^\s*<(!doctype|html)/i.test(text)) {
      return res.status(403).send('Google would not share this sheet. In Google Sheets tap Share → General access → "Anyone with the link" → Viewer, then try again.');
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).send(text);
  } catch (e) {
    return res.status(502).send('Could not reach Google Sheets. Check your connection and try again.');
  }
};
