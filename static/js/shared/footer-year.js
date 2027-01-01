// The footer's year. The page is built with the year of the build; this moves it on when a later year starts
// before the next build. Never back: a device with a wrong clock cannot show an earlier year.
(function () {
  const now = new Date().getFullYear();
  for (const el of document.querySelectorAll("[data-year]")) {
    if (now > Number(el.textContent)) el.textContent = String(now);
  }
})();
