# Evalxiety documentation

## Start from the top

1. [Run the app in mock mode](../README.md#run-it). No API key is needed for the demo.
2. [Try the example support bot](use-your-agent.md#try-the-starter-kit-about-5-minutes).
   Compare its saved baseline and candidate answers; example data is not release evidence.
3. Review answers yourself before reading automated judgments.
4. [Use your own agent](use-your-agent.md): upload saved answers or connect an HTTP endpoint.
5. [Read the no-ship case study](case-studies/no-ship-human-data-decision.md) to understand
   why an improved average score can still be insufficient for release.

HTTP runs may incur costs at your agent endpoint. Optional Claude judging and drafting
require inference access. Start with public or synthetic data; read the guide's privacy
section before importing work material.

## Current references

| Document | Purpose |
|---|---|
| [Root README](../README.md) | Setup, demonstrated results, and limitations |
| [Use your agent](use-your-agent.md) | Inputs, setup, review, and release decisions |
| [Architecture](ARCHITECTURE.md) | Technical design reference |
| [Methodology notes](methodology-notes.md) | Source-derived design notes; not proof every recommendation is implemented |
| [Contributing](../CONTRIBUTING.md) | Development and contribution guidance |
| [Package README](npm-readme.md) | Distribution documentation used by the npm build |

## How this relates to AI Product Lab

[AI Product Lab](https://github.com/richardan01/AI-Product-Lab) currently evaluates agent-session
trajectories and preserves experiment case studies. Evalxiety runs or imports an agent's
answers, supports human review, compares versions, and records a release decision. Both
use evaluation methods; they are not interchangeable, and automatic integration is not
claimed. Record the hypothesis and product learning in the lab and link the relevant evidence.

## Historical plans and audits

[Archive](archive/README.md) contains earlier plans, audits, and a superseded README draft.
Statements such as "nothing is built" or "no license" describe their original context.
Consult current guides and implementation before treating an old checklist as pending work.
