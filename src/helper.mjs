import { remote } from './remote.mjs';

remote(process.argv[3] ?? process.argv[2]).catch((error) => {
  console.error(`bagit: ${error.message}`);
  process.exitCode = 1;
  process.stdin.destroy();
});
