// Language choice for the Czech landing page (learn.html) and the Czech terms and privacy pages, made in the
// browser so they are plain static assets and cost no Worker request. A browser
// whose most preferred language is neither Czech nor Slovak (Slovak readers
// understand Czech) goes to the page's /en twin. ?lang=cs means the reader chose Czech
// (the English pages' "Česky" link and the learn wordmark point there), so it stays.
// Without JavaScript, or without a language list (crawlers, link unfurlers),
// the Czech page is shown. Loaded synchronously in <head> so nothing paints
// first.
(function () {
  "use strict";
  var CZECH_READABLE = { cs: true, sk: true };

  // The Czech page and its English twin.
  var TARGETS = { "/learn": "/learn/en", "/terms": "/terms/en", "/privacy": "/privacy/en" };

  function prefersEnglish(languages) {
    var first = languages && languages.length > 0 && languages[0] ? String(languages[0]) : "";
    var tag = first.trim().toLowerCase();
    if (!tag || tag === "*") return false;
    return !CZECH_READABLE[tag.split("-")[0]];
  }

  try {
    var to = TARGETS[String(window.location.pathname || "").replace(/\.html$/, "").replace(/\/+$/, "")];
    if (!to) return;
    if (/(^|[?&])lang=cs(&|$)/.test(window.location.search)) return;
    var langs = navigator.languages && navigator.languages.length > 0 ? navigator.languages : [navigator.language];
    if (prefersEnglish(langs)) window.location.replace(to);
  } catch {
    // stay on the Czech page
  }
})();
