/**
 * The product's display name, in one place so upstream rebases stay clean.
 * Only user-visible strings use it: the npm package, the `pixel-agents` bin,
 * ~/.pixel-agents paths, hook scripts, message types and extension ids keep
 * upstream's names on purpose (renaming them would break existing installs).
 */
export const PRODUCT_NAME = 'TweenMe Agents';

export const UPSTREAM_NAME = 'Pixel Agents';
export const UPSTREAM_URL = 'https://github.com/pixel-agents-hq/pixel-agents';

/** Credit shown in Settings (and the README); the MIT licence asks us to keep it. */
export const CREDIT_LINE = `${PRODUCT_NAME} is built on ${UPSTREAM_NAME} by Pablo De Lucca, MIT`;
