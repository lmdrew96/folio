import { fetchImage, isUploadedImage } from "./folioData";

/** An image file of the kinds Word can show, with the size to show it at. */
export type WordImage = { type: "png" | "jpg" | "gif"; data: ArrayBuffer; width: number; height: number };

/** An address that works outside Folio's pages. One that isn't an address at
 *  all is left as it was typed. */
export const fullAddress = (url: string): string => {
  try {
    return new URL(url, window.location.origin).href;
  } catch {
    return url;
  }
};

/** Bytes of an image, wherever it lives. A website can refuse to hand over an
 *  image it lets pages show; that throws. */
const bytesOf = async (url: string): Promise<Blob> => {
  if (isUploadedImage(url)) return fetchImage(url);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Image not available (${res.status})`);
  return res.blob();
};

const dataUrl = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error("Couldn't read the image"));
    reader.readAsDataURL(blob);
  });

/** Uploaded images written into the HTML itself: their addresses only work for
 *  someone signed in to Folio with access to the document. */
export const withImagesInside = async (html: string): Promise<string> => {
  const { body } = new DOMParser().parseFromString(html, "text/html");
  const images = [...body.querySelectorAll("img")].filter((img) => isUploadedImage(img.getAttribute("src") ?? ""));
  await Promise.all(
    images.map(async (img) => {
      const url = img.getAttribute("src")!;
      try {
        img.src = await dataUrl(await fetchImage(url));
      } catch (e) {
        console.error("Folio: exported without an image", e);
        img.src = fullAddress(url);
      }
    }),
  );
  for (const el of body.querySelectorAll("[data-url]")) {
    if (isUploadedImage(el.getAttribute("data-url")!)) el.removeAttribute("data-url");
  }
  // One shown as a link (its preview turned off) still needs a full address.
  for (const a of body.querySelectorAll("a")) {
    const href = a.getAttribute("href") ?? "";
    if (isUploadedImage(href)) a.href = fullAddress(href);
  }
  return body.innerHTML;
};

/**
 * An image for a Word file, no wider than `maxWidth`, or null if it can't be
 * had. Photos and WebP are redrawn: Word can't read WebP, and ignores the note
 * in a phone photo that says which way is up.
 */
export const wordImage = async (url: string, shownWidth: number | undefined, maxWidth: number): Promise<WordImage | null> => {
  try {
    let blob = await bytesOf(url);
    const bitmap = await createImageBitmap(blob);
    const { width, height } = bitmap;
    if (blob.type !== "image/png" && blob.type !== "image/gif") {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
      const type = blob.type === "image/jpeg" ? "image/jpeg" : "image/png"; // png keeps see-through parts
      blob = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Couldn't redraw the image"))), type, 0.92),
      );
    }
    bitmap.close();
    const shown = Math.min(shownWidth || width, maxWidth);
    return {
      type: blob.type === "image/jpeg" ? "jpg" : blob.type === "image/gif" ? "gif" : "png",
      data: await blob.arrayBuffer(),
      width: Math.round(shown),
      height: Math.max(1, Math.round((height * shown) / width)),
    };
  } catch (e) {
    console.error("Folio: exported without an image", e);
    return null;
  }
};
