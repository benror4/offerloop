# offerloop

**AI job search, done by you.**

A job-application pipeline that preps the pack and hands it back. You give it a posting URL. It scrapes the role, tailors your resume, writes a cover letter in your voice, and drafts answers to common ATS questions. Everything lands on disk as markdown + PDF.

You read every line. You decide what goes out. You hit submit.

## Why this exists

Most "AI apply" tools ask you to trust a black box acting on your behalf — auto-submitting to forms, forging answers, racing to blast 500 companies before anyone notices. That's fraud-adjacent, it breaks on every ATS, and it burns your reputation the first time a recruiter spots it.

The other extreme — ChatGPT from a blank prompt — produces cover letters that read like they came from ChatGPT from a blank prompt.

offerloop is the middle: agentic prep, human submit. The agent does the grind work (scrape, tailor, draft). You do the part that matters (read, decide, send).

- Generic resumes lose to tailored ones.
- Tailoring every resume by hand is the reason people stop applying.
- Pretending an AI is you is a worse look than admitting you built a tool.

## What it does

Given `offerloop prep <url>`:

1. **Scrapes** the posting (Playwright fallback for JS-heavy career pages).
2. **Loads** your master profile from `./profile/` — `about.md`, `resume.md`, `preferences.md`.
3. **Tailors** — an LLM rewrites your resume bullets to emphasize what the posting asks for, drafts a cover letter in your voice, and produces stock answers to common application questions.
4. **Renders** — markdown → PDF (Chromium, via Playwright).
5. **Writes** — everything lands in `./applications/<id>/`:

   ```
   applications/lindy-intern-engineering-abc123/
     resume.md
     resume.pdf
     cover.md
     cover.pdf
     answers.json
     posting.md       ← scraped job description, for your records
   ```

You open the PDFs, read the cover, paste the answers into the form, hit submit.

## Design choices

A few things offerloop deliberately does *not* do, because the goal is a tool that reads well to the people you're applying to:

- **No auto-submit.** You read the output, you decide what goes out, you click submit. The tool prepares; you're still the applicant.
- **No bulk-apply.** Tailoring is the point. Five well-prepped applications beat fifty generic ones, and scale defeats the only thing that makes the pack useful.
- **No "humanize the AI" post-pass.** Some tools run generated text through a second model whose job is to strip AI tells and defeat detectors. Offerloop doesn't. If the draft reads like AI, the honest move is editing it yourself (which you were going to do anyway) — not laundering it.
- **No CAPTCHA-solving, no credential handling, no identity forgery.** Not in scope, won't be.

## Install

```bash
git clone https://github.com/benror4/offerloop.git
cd offerloop
npm install
npx playwright install chromium
cp .env.example .env   # then fill in OPENAI_API_KEY
```

## Configure your profile

Edit the three files under `./profile/`:

- `about.md` — first-person narrative. Who you are, what you build, what you want.
- `resume.md` — master resume. Keep it ≤ 20 bullets total; the tailoring model picks 8–12 per role and a long master hurts more than it helps.
- `preferences.md` — standard answers (work auth, location, start date, etc.) for the ATS question pack.

## Usage

```bash
# One URL
offerloop prep https://jobs.ashbyhq.com/lindy/...

# With hints (useful when the scrape is thin, e.g. SPA career pages)
offerloop prep https://...foo... --company Lindy --role "Intern, Engineering"

# With extra context (mutual connection, personal reason, etc.)
offerloop prep https://... --extra "Met @benblume at NeurIPS, he suggested I apply"

# Batch — multiple URLs, bounded concurrency, errors don't kill the batch
offerloop prep https://... https://... https://...
offerloop prep --from urls.txt --concurrency 3
```

## Using the prompt directly (no Node required)

The tailoring logic lives in [`prompts/tailor.md`](prompts/tailor.md). If your harness can't run Node — say you're on the ChatGPT web app — you can use offerloop manually:

1. Open [`prompts/tailor.md`](prompts/tailor.md). Copy the whole thing into ChatGPT/Claude/whatever as the system/first message.
2. Paste the job posting text + your `about.md`, `resume.md`, `preferences.md` as the user message.
3. The model returns the JSON schema defined in the prompt. Extract `tailored_resume_md` and `cover_letter` from it.

Same prompt, same output shape, just driven by clipboard instead of the OpenAI SDK. The CLI is a convenience; the prompt is the product.

## Status

**v0.1 — alpha.** Extracted from a larger agent system. The core pipeline (scrape → tailor → PDF) is battle-tested on 50+ real applications. The repo is fresh and the CLI wrapper is new — expect sharp edges.

## License

MIT.
