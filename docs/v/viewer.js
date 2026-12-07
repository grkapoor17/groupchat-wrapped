/* Opens a shared Wrapped. The deck's data lives in this page's #fragment, which
 * browsers never send to a server: we decode it here, type-check every field,
 * and draw the deck. Nothing is fetched except this site's own deck template. */
(async () => {
  "use strict";
  const msg = document.getElementById("msg");
  try {
    let token = location.hash.slice(1);
    try { token = decodeURIComponent(token); } catch (e) { /* already plain */ }
    if (!token) throw new Error("NO_DATA");
    const [data, template] = await Promise.all([
      GCW.decodeShare(token),
      fetch("../app/deck-template.html").then((r) => {
        if (!r.ok) throw new Error("TEMPLATE");
        return r.text();
      }),
    ]);
    if (!data.chat || !data.people.length) throw new Error("BAD_LINK");
    const html = GCW.render(data, template);
    document.open();
    document.write(html);
    document.close();
  } catch (e) {
    const missing = e && e.message === "NO_DATA";
    msg.innerHTML =
      `<h1>${missing ? "This link is missing its Wrapped" : "This link looks incomplete"}</h1>` +
      "<p>The whole deck is stored inside the link, so if it got cut off when it was copied, it can't open. " +
      "Ask whoever sent it to copy the link again.</p>" +
      '<a class="btn" href="../">Make your own Group Chat Wrapped</a>';
  }
})();
