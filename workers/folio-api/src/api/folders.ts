import {
  badRequest,
  json,
  noContent,
  notFound,
  opt,
  optStr,
  readBody,
  strOrNull,
  type Ctx,
} from "../http";

/**
 * The owner's private filing system: the port of convex/folders.ts. Folders
 * nest (parent_id), carry a curated color key, and never delete documents:
 * removing a folder moves its documents and subfolders up one level.
 */

// Mirrors FOLDER_COLORS in src/lib/folders.ts.
const COLOR_KEYS = ["poppy", "mecca", "usugaki", "herbs", "indigo", "violet"];
const NAME_MAX = 80;

type FolderRow = {
  id: string;
  owner_id: string;
  name: string;
  color: string | null;
  parent_id: string | null;
  created_at: number;
};

const cleanName = (name: string): string => {
  const trimmed = name.trim().slice(0, NAME_MAX);
  return trimmed.length > 0 ? trimmed : "New folder";
};

const checkColor = (color: string | null | undefined): string | null => {
  if (color === null || color === undefined) return null;
  if (!COLOR_KEYS.includes(color)) throw badRequest("Unknown folder color");
  return color;
};

/** The caller's folder, or a 404 for "missing" and "not yours" alike. */
export const ownFolder = async (db: D1Database, folderId: string, ownerId: string): Promise<FolderRow> => {
  const folder = await db.prepare("SELECT * FROM folders WHERE id = ?").bind(folderId).first<FolderRow>();
  if (!folder || folder.owner_id !== ownerId) throw notFound();
  return folder;
};

/** GET /folders: every folder the caller owns, flat; the client builds the tree. */
export const listFolders = async (ctx: Ctx): Promise<Response> => {
  const { results } = await ctx.db
    .prepare("SELECT * FROM folders WHERE owner_id = ? LIMIT 2000")
    .bind(ctx.userId)
    .all<FolderRow>();
  return json(
    results.map((f) => ({
      _id: f.id,
      name: f.name,
      color: opt(f.color),
      parentId: opt(f.parent_id),
      createdAt: f.created_at,
    })),
  );
};

/** POST /folders { name, parentId?, color? } → { id } */
export const createFolder = async (ctx: Ctx, request: Request): Promise<Response> => {
  const body = await readBody(request);
  const name = optStr(body, "name") ?? "";
  const parentId = optStr(body, "parentId");
  const color = checkColor(optStr(body, "color"));
  if (parentId) await ownFolder(ctx.db, parentId, ctx.userId);

  const id = crypto.randomUUID();
  await ctx.db
    .prepare("INSERT INTO folders (id, owner_id, name, color, parent_id, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, ctx.userId, cleanName(name), color, parentId ?? null, Date.now())
    .run();
  return json({ id }, 201);
};

/**
 * PATCH /folders/:id { name?, color?, parentId? }: rename, recolor (null
 * clears), or move (null = top level). Refuses to move a folder into itself
 * or any of its own descendants, which would detach a loop.
 */
export const updateFolder = async (ctx: Ctx, request: Request, folderId: string): Promise<Response> => {
  const body = await readBody(request);
  await ownFolder(ctx.db, folderId, ctx.userId);

  const name = optStr(body, "name");
  const color = strOrNull(body, "color");
  const parentId = strOrNull(body, "parentId");

  if (parentId) {
    let cursor: string | null = parentId;
    while (cursor) {
      if (cursor === folderId) throw badRequest("Can't move a folder inside itself");
      const ancestor = await ownFolder(ctx.db, cursor, ctx.userId);
      cursor = ancestor.parent_id;
    }
  }

  const sets: string[] = [];
  const values: (string | null)[] = [];
  if (name !== undefined) {
    sets.push("name = ?");
    values.push(cleanName(name));
  }
  if (color !== undefined) {
    sets.push("color = ?");
    values.push(checkColor(color));
  }
  if (parentId !== undefined) {
    sets.push("parent_id = ?");
    values.push(parentId);
  }
  if (sets.length === 0) throw badRequest("Nothing to change");

  await ctx.db
    .prepare(`UPDATE folders SET ${sets.join(", ")} WHERE id = ?`)
    .bind(...values, folderId)
    .run();
  return noContent();
};

/** DELETE /folders/:id: its documents and subfolders move up to its parent.
 *  Deleting a folder never deletes writing. */
export const deleteFolder = async (ctx: Ctx, folderId: string): Promise<Response> => {
  const folder = await ownFolder(ctx.db, folderId, ctx.userId);
  await ctx.db.batch([
    ctx.db.prepare("UPDATE folders SET parent_id = ? WHERE parent_id = ?").bind(folder.parent_id, folderId),
    // Soft-deleted documents too, so an Undo still lands somewhere real.
    ctx.db.prepare("UPDATE documents SET folder_id = ? WHERE folder_id = ?").bind(folder.parent_id, folderId),
    ctx.db.prepare("DELETE FROM folders WHERE id = ?").bind(folderId),
  ]);
  return noContent();
};
