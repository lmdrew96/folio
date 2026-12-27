/** What pictures a document can hold. Shared with the browser, which checks a
 *  file before sending it. SVG is left out: it can carry scripts. */
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const WRONG_TYPE = "Only PNG, JPEG, GIF and WebP pictures can be added";
export const TOO_LARGE = "Images can be up to 10 MB";

/** Where a document's pictures are kept in R2. */
export const imagesPrefix = (documentId: string): string => `images/${documentId}/`;
