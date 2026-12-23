# 0004. Trust

- **Status:** accepted, 0.1.0
- **Context:** A rule's body is sent to the model. A cloned repository can ship
  rule files.

## Decision

| ID | Rule |
|---|---|
| **TRUST-1** | A project rule loads only when the hash of its whole text was approved in a review. This holds for both project folders. |
| **TRUST-2** | A changed file needs the review again, unless the user made the change in `/rules` (RB-19). |
| **TRUST-3** | Without a UI there is no review, and an unreviewed rule stays out. |
| **TRUST-4** | Only approvals of `.md` files directly inside a `.pi/rules/` folder are imported, by their exact hash. An approval of permission rules never is. |
| **TRUST-5** | The review shows the path and the whole text of every file it asks about. A long text takes more pages, and only the last page can approve. |
| **TRUST-6** | Text from a rule file, its name included, reaches the terminal only with control and invisible characters replaced. |

## Limits

- Nothing here stops the model from editing the trust store. A permission
  extension such as pi-keeper asks before a write to the agent folder.
- The judge sends the claim, the commands and the end of their output to its
  model's provider. That output can try to steer it into a "yes".
