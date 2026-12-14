---
layout: page
title: About
description: Hamza Gedikkaya is a Ruby on Rails developer focused on performance, static analysis and Rails internals, and the builder of EagerEye and Meridian.
permalink: /about.html
eyebrow: About
heading: Hi, I'm Hamza.
lead: Ruby on Rails developer. I write about Rails, performance, and the open-source tools I build.
---

This site — *The Rabbit Hole* — is my blog and portfolio. It's where I write up the deep dives: Rails internals, the performance traps that don't show up in your logs, and the tools I end up building to catch them.

## Currently building

{% for project in site.data.projects -%}
- **[{{ project.name }}]({{ project.repo }})** — {{ project.summary }}
{% endfor %}

## Stack

Ruby on Rails · PostgreSQL · Hotwire · Tailwind · RSpec — with a particular interest in static analysis, AST tooling, and Rails internals.

## Reach me

[LinkedIn]({{ site.socials.linkedin }}) · [GitHub]({{ site.socials.github }}) · [{{ site.email }}](mailto:{{ site.email }})
