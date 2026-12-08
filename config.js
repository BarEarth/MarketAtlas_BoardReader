/*
 * Atlas Board public configuration.
 * Google OAuth Client ID and Firebase Web config are public identifiers.
 * Do not put private keys, service-account JSON, or client secrets here.
 */
window.ATLAS_READER_CONFIG = {
  googleClientId: "PASTE_YOUR_GOOGLE_OAUTH_WEB_CLIENT_ID_HERE",
  firebase: {
    apiKey: "PASTE_FIREBASE_API_KEY_HERE",
    authDomain: "YOUR_PROJECT_ID.firebaseapp.com",
    projectId: "YOUR_PROJECT_ID",
    appId: "PASTE_FIREBASE_APP_ID_HERE",
    syncNamespace: "MarketAtlas-MyData"
  }
};
