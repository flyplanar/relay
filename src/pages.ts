import { createHash } from 'node:crypto';

/**
 * What a browser shows for an invitation link when the app did not open, as when the link is pasted
 * in Safari's address bar. The secrets are after the `#`, which browsers do not send. A page only
 * reaches them with a script: this one copies the link into the button, under the app's own scheme.
 * It is the only script the policy lets run, and nothing on the page may contact a server.
 */
const SCRIPT = `
const show = () => {
  const complete = /^#1\\.[\\w-]{22}\\.[\\w-]{43}\\.[\\w-]{43}$/.test(location.hash);
  for (const button of document.querySelectorAll('.open')) {
    button.hidden = !complete;
    if (complete) button.href = 'planar://' + location.host + '/share/' + location.hash;
    else button.removeAttribute('href');
  }
};
addEventListener('hashchange', show);
show();
`;

const page = (lang: string, title: string, button: string, text: string) =>
  `<section lang="${lang}"><h1>${title}</h1><a class="open" hidden>${button}</a>${text}</section>`;

/** `privacyUrl` comes from the configuration, already normalised by the URL parser. */
export const invitePage = (privacyUrl: string | null) => `<!doctype html>
<html lang="fr">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Planar</title>
<style>
:root { color-scheme: light dark; font: 17px/1.5 system-ui, sans-serif; }
body { max-width: 34rem; margin: 0 auto; padding: 12vh 1.5rem 3rem; }
h1 { font-size: 1.5rem; line-height: 1.25; margin: 0 0 .75rem; }
section + section, footer { margin-top: 3rem; }
.open:not([hidden]) { display: block; margin: 1.25rem 0; padding: .8rem 1rem; border-radius: 14px; background: #1a5fd0; color: #fff; font-weight: 600; text-align: center; text-decoration: none; }
.open:active { opacity: .7; }
</style>
${page('fr', 'On partage ses vols avec toi', 'Ouvrir dans Planar', '<p>Ouvre ce lien sur un téléphone où Planar est installé. Si tu viens d’installer l’app, reviens au message et touche le lien à nouveau.</p><p>Si l’app ne s’ouvre pas, copie le lien, puis dans Planar : Vols, Amis, « J’ai reçu un lien ».</p><p>Le lien ne sert qu’une fois : ne le transfère à personne.</p>')}
${page('en', 'Someone is sharing their flights with you', 'Open in Planar', '<p>Open this link on a phone that has Planar installed. If you have just installed the app, go back to the message and tap the link again.</p><p>If the app does not open, copy the link, then in Planar: Flights, Friends, “I received a link”.</p><p>The link works only once: do not forward it.</p>')}
${privacyUrl ? `<footer><a href="${privacyUrl.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}" rel="noreferrer">Confidentialité · Privacy</a></footer>` : ''}
<script>${SCRIPT}</script>
</html>
`;

export const PAGE_POLICY = `default-src 'none'; script-src 'sha256-${createHash('sha256').update(SCRIPT).digest('base64')}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
