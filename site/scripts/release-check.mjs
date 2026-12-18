// Run before publishing the page, not as part of the build: until the repository exists the address is empty.
import { repository } from "../src/data/repository.mjs";

if (!/^https:\/\/[^<>\s]+[^<>\s/]$/.test(repository)) {
  console.error(`not ready to publish: src/data/repository.mjs holds ${JSON.stringify(repository)}, so the page links to no source and its clone command cannot be run. Set the public https address, without a trailing slash.`);
  process.exit(1);
}
console.log("repository address: " + repository);
