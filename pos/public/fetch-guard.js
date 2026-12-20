// The till's own guard (the wallet's public/fetch-guard.js is not touched): same origin, plus GET of the public
// price and of a 64-hex paid marker. The CSP in _headers is the boundary; this is the second layer.
(function () {
  "use strict";
  var ALLOWED = /^https:\/\/data\.spendrr\.app\/(price\.json|paid\/[0-9a-f]{64})$/;
  var realFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    var request;
    try {
      // Built once and reused, so what is checked is what is sent; no redirect may carry it elsewhere.
      request = new Request(input, Object.assign({}, init, { redirect: "error" }));
    } catch {
      return Promise.reject(new Error("Blocked unexpected network request"));
    }
    var sameOrigin = new URL(request.url).origin === window.location.origin;
    if (!sameOrigin && !(request.method === "GET" && ALLOWED.test(request.url))) {
      return Promise.reject(new Error("Blocked unexpected network request"));
    }
    return realFetch(request);
  };
})();
