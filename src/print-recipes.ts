import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, link, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { getConfigPath } from "./config.js";

export const recipeName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const optionsSchema = z.object({
  printer: z.string().min(1), plate: z.number().int().positive().safe(), ams_slot: z.number().int().min(0).max(15),
});
const manifestSchema = optionsSchema.extend({
  version: z.literal(1), folder: z.string().regex(/^artifact-[a-zA-Z0-9]{6}$/),
  original: z.string().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

type Options = z.infer<typeof optionsSchema>;
const maxFileBytes = 512 * 1024 * 1024;

export async function fileSha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export class PrintRecipes {
  constructor(private readonly dir = join(dirname(getConfigPath()), "recipes")) {}

  async save(name: string, source: string, options: Options, validate: (file: string, plate: number) => Promise<unknown>) {
    recipeName.parse(name);
    options = optionsSchema.parse(options);
    if (!source.toLowerCase().endsWith(".3mf")) throw new Error("Choose a sliced 3MF file.");
    const entry = await stat(source);
    if (!entry.isFile() || entry.size > maxFileBytes) throw new Error("Choose a regular sliced 3MF file no larger than 512 MiB.");
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const folder = await mkdtemp(join(this.dir, "artifact-"));
    let saved = false;
    try {
      const file = join(folder, "plate.3mf");
      await copyFile(source, file);
      if ((await stat(file)).size > maxFileBytes) throw new Error("The saved file exceeds 512 MiB.");
      await validate(file, options.plate);
      const sha256 = await fileSha256(file);
      const manifest = join(folder, "recipe.json");
      await writeFile(manifest, JSON.stringify({ version: 1, ...options, original: basename(source), folder: basename(folder), sha256 }), { mode: 0o600 });
      try { await link(manifest, join(this.dir, `${name}.json`)); }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new Error("That recipe already exists. Choose a new name to save another version.");
        throw err;
      }
      saved = true;
      return sha256;
    } finally {
      if (!saved) await rm(folder, { recursive: true, force: true });
    }
  }

  async list(): Promise<string[]> {
    try {
      return (await readdir(this.dir, { withFileTypes: true })).filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
        .map((entry) => entry.name.slice(0, -5)).filter((name) => recipeName.safeParse(name).success).sort();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
  }

  async load(name: string) {
    recipeName.parse(name);
    const raw = await readFile(join(this.dir, `${name}.json`), "utf8").catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") throw new Error("Recipe not found. Use list_print_recipes.");
      throw err;
    });
    const entry = manifestSchema.parse(JSON.parse(raw));
    const file = join(this.dir, entry.folder, "plate.3mf");
    const info = await stat(file);
    if (!info.isFile() || info.size > maxFileBytes || await fileSha256(file) !== entry.sha256) {
      throw new Error("The saved 3MF no longer matches this recipe. Save a new recipe from the correct slice.");
    }
    return { ...entry, file };
  }
}
