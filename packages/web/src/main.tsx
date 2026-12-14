import { appearanceKey, applyAppearance, parseAppearance, readChoice } from './theme/preferences.ts';

// Keep the pairing secret out of history before loading React or starting any requests.
function boot() {
  const tv = location.pathname === '/tv';
  const ticket = tv ? location.hash.slice(1) : '';
  if (tv && location.hash) history.replaceState(null, '', '/tv');
  applyAppearance(parseAppearance(readChoice(appearanceKey)));
  void import('./App.tsx').then(({ mount }) => mount(tv, ticket));
}

boot();
window.addEventListener('hashchange', () => {
  if (location.pathname === '/tv' && location.hash) boot();
});
window.addEventListener('pageshow', event => {
  if (event.persisted) boot();
});
