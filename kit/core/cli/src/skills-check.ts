import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export type SkillProblem = { skill: string; path: string; code: string; message: string };

type Schema = {
  commands: { name: string; options: { flag: string }[] }[];
  globalOptions: { flag: string }[];
};

function lines(text: string): string[] {
  return text.replace(/\r?\n$/, "").split(/\r?\n/);
}

function frontmatterValue(header: string[], key: string): string {
  const value =
    header
      .find((line) => line.startsWith(`${key}:`))
      ?.slice(key.length + 1)
      .trim() ?? "";
  return value.replace(/^(["'])(.*)\1$/, "$2");
}

function inside(folder: string, file: string): boolean {
  const fromFolder = relative(folder, file);
  return !!fromFolder && fromFolder !== ".." && !fromFolder.startsWith(`..${sep}`) && !isAbsolute(fromFolder);
}

function resolvesToFile(folder: string, target: string): boolean {
  try {
    const file = realpathSync(target);
    return inside(realpathSync(folder), file) && statSync(file).isFile();
  } catch {
    return false;
  }
}

export function checkSkills(dir: string, opts?: { schema?: Schema }): SkillProblem[] {
  const problems: SkillProblem[] = [];
  const schema = opts?.schema;
  const allowedFlags = new Map(
    schema?.commands.map(({ name, options }) => [
      name,
      new Set([...options, ...schema.globalOptions].map(({ flag }) => flag)),
    ]),
  );

  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const skill = entry.name;
    const folder = join(dir, skill);
    const main = join(folder, "SKILL.md");
    const report = (path: string, code: string, message: string) => problems.push({ skill, path, code, message });

    function inspect(path: string, content: string[]) {
      let fence = 0;
      for (const line of content) {
        const [, marker = "", suffix = ""] = /^\s*(`{3,})(.*)$/.exec(line) ?? [];
        if (marker && !fence) {
          fence = marker.length;
          continue;
        }
        if (marker && marker.length >= fence && !suffix.trim()) {
          fence = 0;
          continue;
        }
        if (fence && schema) {
          const commandLine = line.replace(/<[^<>]*>/g, "<…>");
          for (const [, command = "", args = ""] of commandLine.matchAll(
            /(?:^|[\s"'(=])(?:bun\s+kit\/core\/cli\/src\/main\.ts|kit)\s+([a-z0-9][a-z0-9-]*)(?=\s|$|["';|&)])([^;|&\n]*)/gi,
          )) {
            const allowed = allowedFlags.get(command);
            if (!allowed) {
              report(path, "skill-unknown-flag", `Unknown kit command: ${command}`);
              continue;
            }
            for (const [, flag = ""] of args.matchAll(/(?:^|\s|\[)(--[a-z0-9][a-z0-9-]*)/gi)) {
              if (!allowed.has(flag)) report(path, "skill-unknown-flag", `Unknown flag for kit ${command}: ${flag}`);
            }
          }
        }
        for (const [, angle, bare, shorthand] of line.matchAll(
          /\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+["'][^\n]*?["'])?\s*\)|`(references\/[^\s`]+)`/g,
        )) {
          const link = angle ?? bare ?? shorthand;
          if (!link || /^(?:https?:\/\/|#)/i.test(link) || isAbsolute(link)) continue;
          const destination = link.split("#", 1)[0] ?? "";
          const target = resolve(shorthand ? folder : dirname(path), destination);
          // a backticked `references/<file>` may name another skill's reference ("skill kit-x `references/y.md`")
          const sibling = shorthand && readdirSync(dir).some((other) => existsSync(join(dir, other, destination)));
          if (!resolvesToFile(folder, target) && !sibling)
            report(path, "skill-link-missing", `Missing skill file: ${link}`);
        }
      }
    }

    if (!resolvesToFile(folder, main)) {
      report(main, "skill-frontmatter", "Expected a SKILL.md file with name and description frontmatter");
    } else {
      const file = lines(readFileSync(main, "utf8"));
      const end = file[0] === "---" ? file.indexOf("---", 1) : -1;
      const header = end < 0 ? [] : file.slice(1, end);
      const name = frontmatterValue(header, "name");
      const description = frontmatterValue(header, "description");
      if (!name || !description) {
        report(main, "skill-frontmatter", "Expected YAML frontmatter with name and description");
      }
      if (name && (name !== skill || !/^[a-z0-9-]{1,64}$/.test(name))) {
        report(main, "skill-name", "Name must match the folder and contain 1–64 lowercase letters, digits or hyphens");
      }
      if (description && (!description.startsWith("Use when") || [...description].length > 100)) {
        report(main, "skill-description", 'Description must start with "Use when" and fit in 100 characters');
      }
      const body = file.slice(end + 1);
      // a managed block (`<!-- kit:begin x -->` .. `<!-- kit:end x -->`, e.g. a distribution's licence notice) and the
      // blank line after it are not the author's text: they do not count against the limit
      let managed = 0;
      for (let i = 0, open = -1; i < body.length; i++) {
        if (/^<!-- kit:begin [\w-]+ -->$/.test(body[i] ?? "")) open = i;
        else if (open >= 0 && /^<!-- kit:end [\w-]+ -->$/.test(body[i] ?? "")) {
          managed += i - open + 1 + (body[i + 1] === "" ? 1 : 0);
          open = -1;
        }
      }
      const own = body.length - managed;
      if (end >= 0 && own > 120) {
        report(main, "skill-body-too-long", `Skill body has ${own} lines (limit 120)`);
      }
      inspect(main, body);
    }

    function inspectFiles(directory: string, references: boolean) {
      if (!existsSync(directory)) return;
      for (const child of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, child.name);
        if (child.isDirectory()) {
          if (references) report(path, "skill-reference-too-long", "References cannot contain subdirectories");
          inspectFiles(path, references);
        } else if (resolvesToFile(folder, path)) {
          const text = readFileSync(path, "utf8");
          const content = text ? lines(text) : [];
          if (content.length > 300) {
            report(path, "skill-reference-too-long", `File has ${content.length} lines (limit 300)`);
          }
          if (references) inspect(path, content);
        }
      }
    }

    inspectFiles(join(folder, "references"), true);
    inspectFiles(join(folder, "scripts"), false);
  }
  return problems;
}
