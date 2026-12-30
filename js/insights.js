/* The approved forecast's AI brief (GET /insights), for Generate report (js/main.js).
   The AI Insights page itself shows the organization's story (js/insights-story.js). */
(function () {
  var INSIGHTS_API = 'https://ktksptlz75.execute-api.us-east-1.amazonaws.com/insights';
  var lastData = null;
  var fetchPromise = null;

  // GET /insights requires the signed-in user's Cognito ID token; the API resolves it to an
  // organization and serves only that org's brief. A 404 means none is written yet.
  window.fetchInsights = function () {
    if (lastData) return Promise.resolve(lastData);
    if (fetchPromise) return fetchPromise;
    fetchPromise = APRA_SESSION.fetch(INSIGHTS_API)
      .then(function (r) {
        if (r.status === 404) { var none = new Error('none'); none.none = true; throw none; }
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (data) {
        if (data.error) throw new Error(data.error);
        lastData = data;
        return data;
      })
      .finally(function () { fetchPromise = null; });
    return fetchPromise;
  };

  // Called when a scenario is approved, so the next report reads the new brief.
  window.invalidateInsights = function () { lastData = null; };
})();
