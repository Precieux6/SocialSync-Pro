// socialsync-pro-backend/src/config/meta.js
// Version unique de la Graph API Meta, utilisée par toutes les connexions, publications,
// statistiques, commentaires et révocations Facebook / Instagram.
// Surcharge possible par META_GRAPH_VERSION (même variable que dans .env.example).
export const META_GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v27.0';
export const META_GRAPH = `https://graph.facebook.com/${META_GRAPH_VERSION}`;
export const META_DIALOG = `https://www.facebook.com/${META_GRAPH_VERSION}/dialog/oauth`;
