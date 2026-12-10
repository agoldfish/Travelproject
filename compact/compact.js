// Compact variant helpers. ../app.js does all the work; this only manages the Options menu
// and registers the shared service worker from the app's root, so push alerts still work here.
(() => {
  const opts = document.getElementById('options');
  const form = document.getElementById('fromForm');
  const homeName = document.getElementById('homeName');

  // Open Options when there's something to do in it: the search form appears, or home isn't set yet.
  const check = () => {
    if (!form.hidden || homeName.textContent.trim() === 'not set') opts.open = true;
  };
  new MutationObserver(check).observe(form, { attributes: true, attributeFilter: ['hidden'] });
  check();

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('../sw.js', { scope: '../' }).catch(() => {});
  }
})();
