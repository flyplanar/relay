/**
 * What a browser shows for an invitation link when the app did not open. The secrets are after the
 * `#`, which browsers do not send, and this page has no script: nothing here can read them.
 */
const page = (lang: string, title: string, text: string) => `<section lang="${lang}"><h1>${title}</h1>${text}</section>`;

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
</style>
${page('fr', 'On partage ses vols avec toi', '<p>Ouvre ce lien sur un téléphone où Planar est installé. Si tu viens d’installer l’app, reviens au message et touche le lien à nouveau.</p><p>Si l’app ne s’ouvre pas, copie le lien, puis dans Planar : Vols, Amis, « J’ai reçu un lien ».</p><p>Le lien ne sert qu’une fois : ne le transfère à personne.</p>')}
${page('en', 'Someone is sharing their flights with you', '<p>Open this link on a phone that has Planar installed. If you have just installed the app, go back to the message and tap the link again.</p><p>If the app does not open, copy the link, then in Planar: Flights, Friends, “I received a link”.</p><p>The link works only once: do not forward it.</p>')}
${privacyUrl ? `<footer><a href="${privacyUrl.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}" rel="noreferrer">Confidentialité · Privacy</a></footer>` : ''}
</html>
`;

export const PAGE_POLICY = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
