---
layout: home

hero:
  name: Dev Agent
  text: Code review and issue work in GitLab
  tagline: Run coding agents in isolated workspaces on infrastructure you control.
  actions:
    - theme: brand
      text: Deploy Dev Agent
      link: /guide/getting-started
    - theme: alt
      text: Explore the documentation
      link: /overview

features:
  - title: Use an instance
    details: Trigger a review, approve a plan, or follow the resulting task in the console.
    link: /guide/using-dev-agent
  - title: Run an instance
    details: Configure GitLab access, runner images, storage, and upgrades.
    link: /operations/deploy
  - title: Contribute
    details: Follow a task from its webhook through the runner and verify your changes.
    link: /development/
---

## How a task runs

1. A GitLab merge request, issue, or comment triggers a task.
2. The agent works in an isolated Docker or AX workspace. You can follow progress in the console.
3. Dev Agent sends the result back to GitLab. Implementation work can go through plan approval before the agent starts making changes.
