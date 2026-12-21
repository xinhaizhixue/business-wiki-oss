# Night Garden

Run `node examples/night-garden/run.mjs` from the checkout or the unpacked npm package. It uses a disposable home and two temporary workspaces. No model, native Hook, scheduler, network access or account is required. Both workspaces are deleted when the example exits.

A fictional print studio revises the location of a proof. The exercise stores the first instruction, checks duplicate detection and applies a new revision with the same source URI. It verifies that the old evidence still exists and that another workspace cannot search it until a deliberate export, preview and import. A second import inserts nothing. A read-only MCP discovery call closes the exercise.

To see a reviewed knowledge page with an Agent of your choice, create an empty workspace, run `business-wiki-oss init --repos none` and configure an authenticated background provider using the [Agent guide](../../docs/agents.md). Run `business-wiki-oss add /absolute/path/to/proof.md`, then `business-wiki-oss work --max-rounds 1 --receipt`. Check the resulting status and search for `risograph`. Add `revision.md` and repeat. Review the citations and publication decision before relying on the result. A source receipt alone confirms intake.
