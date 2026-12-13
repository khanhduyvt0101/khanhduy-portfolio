# Blog standard and the blog image command (note 0.2.0-blog-images-standard)

Verified: `bun test kit/core/autopilot/blog.test.ts` (image command resolution config > environment > host file,
`""` = none; a blog run's prompt names the command or the no-command fallback, other jobs do not; the template
takes the keyword queue first, refresh before new, falls back to the search numbers with `keyword queue empty`).
A host image command that implements the contract in `skills/kit-growth/references/blog.md` generated a real hero
and diagram for a two-language test post (raw files kept with hashes, crops, WebP widths, metadata, manifest),
re-rendered code-drawn Vietnamese labels without a new generation, edited one image in place (same paths,
version 2, history), and its `check --publish` passed after the images were looked at and approved.

Not verified: a real `blog` job run that uses the command end to end (post, images, gate, merge, deploy), a real
`docs/seo/keywords.json` written by the keywords job, product prompts that override `blog.md` (they take the
queue and image lines by hand).
