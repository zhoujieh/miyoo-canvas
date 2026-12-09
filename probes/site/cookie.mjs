// Sid and pref targets adapted from S0-b app.mjs. Only cookie names leave the fixture.
export function cookie(req, res, url) {
  const path = url.pathname.replace(/whoami$/, "");
  if (!/^\/cookie\/[a-f0-9-]+\/$/.test(path)) return false;
  const marker = path.split("/")[2];
  const cookieNames = (req.headers.cookie || "").split(";")
    .map(part => part.trim().split("="))
    .filter(([name, value]) => (name === "sid" || name === "pref") && value === marker)
    .map(([name]) => name).sort();
  const site = req.headers["sec-fetch-site"] || null;
  if (url.pathname.endsWith("/whoami")) {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ cookieNames, site }));
    return true;
  }
  if (url.searchParams.has("cleanup")) {
    res.setHeader("Set-Cookie", ["sid", "pref"].map(name =>
      name + "=; Max-Age=0; HttpOnly; Path=" + path));
  } else {
    res.setHeader("Set-Cookie", "sid=" + marker + "; HttpOnly; Path=" + path + "; SameSite=Lax");
  }
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.end(`<!doctype html><meta charset="utf-8"><title>Cookie probe</title>
    <main>Cookie probe</main><script>window.s1dSite=${JSON.stringify(site)};</script>
    <script src="/bridge.js"></script><script type="module" src="/cookie.js"></script>`);
  return true;
}
