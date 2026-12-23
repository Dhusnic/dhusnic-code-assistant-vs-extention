# Testing with Infraon Code Assistant

## Commands

| Command | Use it for | Output |
|---|---|---|
| `/qa <url or feature>` | Testing an app in a real browser | Report in `test-reports/` |
| `/automate <url and flow>` | Writing Playwright tests that have been run and shown to fail when they should | Spec files in your test folder |
| `/testcases <requirement>` | Manual test cases | CSV in `test-cases/`, in the Azure Test Plans import layout |
| `/fix <bug>` | A bug, test first | A failing test, then the fix |

Import one case from a `/testcases` file first, to check that the columns match your project.

## What the test browser handles

- Chrome, Edge or another Chromium browser. Set `infraonAssistant.testing.browserPath` to choose one.
- Iframes, including cross-origin ones. When two iframes match, name one: `frame=#pay >> text=Submit`.
- Open shadow DOM. Closed shadow roots cannot be reached.
- New tabs: a tab the page opens becomes current. `{"switch_tab": 0}` and `{"close_tab": true}` move between them.
- Mobile and tablet are screen emulation. Native mobile and desktop apps are not supported.
- `browser_audit` looks at the top document only, not inside iframes.

For Firefox or WebKit, add them as projects in the Playwright config; the generated tests are ordinary Playwright.

## Unattended runs

**Regression tests** do not need the extension or a model: run the Playwright specs in your CI on company agents. Ask `/automate` for a pipeline, or start from this Azure Pipelines file and use your internal npm registry and agent pool:

```yaml
pool: { name: <your self-hosted pool> }
steps:
  - script: npm ci
  - script: npx playwright test --reporter=line,junit
    env:
      PLAYWRIGHT_JUNIT_OUTPUT_NAME: results.xml
      TEST_PASSWORD: $(TEST_PASSWORD)
  - task: PublishTestResults@2
    condition: succeededOrFailed()
    inputs: { testResultsFiles: results.xml }
```

**Scheduled `/qa` runs** (**Infraon Assistant: Scheduled Tasks**) run only while VS Code is open and stop at approval prompts. To let the testing tools run without asking, add allow rules to `.infraon/settings.json` in the test project:

```json
{ "permissions": { "allow": ["browser_open", "browser_act", "browser_simulate", "api_test"] } }
```

These rules let the agent click, submit and call APIs without asking, so use them only against a test environment.

## Keeping code and data inside the company

- Page text, API responses and database rows are sent to the company LLM gateway. Use test data.
- Turn off `infraonAssistant.web.enabled` if nothing should be fetched from the internet.
- Use only internally hosted MCP servers and no cloud testing or reporting services.
- Approved commands can still reach the network; restrict that with the firewall.
