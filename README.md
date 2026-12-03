# BaGIT

BaGIT is a prototype peer-to-peer Git forge for Tor onion services. A contributor can publish a branch, open a pull request, and review it while offline. Once peers synchronize, any peer with a complete copy can serve the Git history and discussion. The repository owner signs updates to `main` with a key created on their computer.

## Set up a peer

Install Git, Node.js 18.18 or newer, and a Tor daemon. BaGIT uses only Node's standard library. Add the BaGIT directory to `PATH` so Git can find the remote helper. In PowerShell, run these commands from the BaGIT directory before switching to your working repository.

```powershell
$BaGit = (Resolve-Path .\bagit.mjs).Path
$env:PATH = "$(Split-Path $BaGit);$env:PATH"
```

On Linux and macOS, make `git-remote-bagit` executable with `chmod +x git-remote-bagit` and add its directory to `PATH`.

For a peer that serves repositories, configure the following in your Tor daemon. Replace the hidden service directory with a private absolute path appropriate for the machine. Give each serving peer its own Tor onion service directory. Tor writes the peer's `.onion` address in that directory's `hostname` file.

```text
SocksPort 127.0.0.1:9050
HiddenServiceDir /absolute/private/path/bagit-onion
HiddenServicePort 80 127.0.0.1:8787
```

Set `BAGIT_SOCKS_PORT` if Tor listens on another port. A peer that only reads can use the SOCKS port without hosting an onion service. The CLI writes to `~/.bagit` by default. Set `BAGIT_HOME` to use a separate state directory for each test peer.

## Publish and clone

From an existing Git working copy with at least one commit, create a BaGIT repository and publish the initial `main`. Set `$Onion` to your onion service hostname.

```powershell
$Repo = node $BaGit init
$OwnerCode = node $BaGit share $Repo $Onion
git remote add bagit "bagit::$OwnerCode"
git push bagit HEAD:refs/heads/main
node $BaGit serve 8787 $Repo
```

Give the share code to a contributor or an independent seed. On a fresh peer, clone with the CLI or enroll and sync without making a working copy.

```powershell
node $BaGit clone $OwnerCode project

# On an independent seed
$Repo = node $BaGit join $OwnerCode
node $BaGit sync $Repo
$SeedCode = node $BaGit share $Repo $SeedOnion
node $BaGit serve 8787 $Repo
```

Share the seed's code with readers who should be able to clone while the publisher is offline. A share code accepts up to eight onion peer hints. `sync` pulls from those hints or from the peer addresses given on the command line. Run `sync` again to pick up changes. `clone` leaves the working tree unpopulated. Inspect the history with `git log` and `git show` before checking out code you trust.

## Review and merge

After checking out a branch and committing a change, a contributor can push to their own namespace and open a pull request. Start `serve` on the contributor's peer so others can sync it. `$PullRequest` is also the first revision ID.

```powershell
$TopicRef = node $BaGit topic-ref $Repo fix-docs
git push origin "HEAD:$TopicRef"
$PullRequest = node $BaGit propose $Repo fix-docs 'Fix documentation'
```

A maintainer can sync from that contributor and review the proposed change. Pass a path and line number after the comment for inline feedback. Contributors can push another commit and use `revise` to publish a new revision while preserving comments on the old one.

```powershell
node $BaGit sync $Repo $ContributorOnion
node $BaGit fetch bagit
node $BaGit review $Repo $PullRequest
node $BaGit comment $Repo $PullRequest 'Looks good' README.md 1
git merge --no-ff "refs/remotes/bagit/$($TopicRef.Substring(11))"
node $BaGit merge $Repo $PullRequest
```

Run the merge in the maintainer's working copy on the branch whose history you intend to publish. `bagit merge` publishes an existing Git commit after verifying it contains both the current `main` and the selected revision. Run `node $BaGit status $Repo` to inspect branch tips and conflicting updates.

## Prototype limits

- Application connections go to a loopback SOCKS5 listener and request validated v3 onion hostnames. There are no clearnet trackers, DNS requests for peer addresses, or direct-network fallback paths. Tor still connects to the Tor network. Settings for a system firewall and the behavior of separately invoked Git and other programs belong to the host environment.
- A push saves a signed update on the local peer. Another peer must sync from it for replication. BaGIT currently uses explicit peer hints and independent seeders. Automatic discovery, background replication, and software updates are future work.
- Repositories and discussions served by this prototype are public to anyone who knows the onion address and repository ID. Share codes carry peer hints and a repository identity. They provide no access control. Git history contains commit metadata and may contain past secrets. Review what you publish before seeding it.
- Repository-specific Ed25519 private keys are stored in `BAGIT_HOME`. Keep a private backup of the maintainer's key and use a single active copy for publishing `main`. Conflicting signed `main` updates stop Git ref advertisement and are visible in `status`. This prototype has no key rotation or conflict-resolution command.
- The prototype supports SHA-1 Git repositories and fast-forward branch updates, including ordinary merge commits. It uses full snapshots limited to 16 MiB each, with a 256 MiB snapshot quota and 512 events per repository per peer. Force pushes, tags, Git LFS transfer, squash-merge verification, and multi-maintainer authorization are outside this release.

## Verify the workflow

Run `node --test` for the end-to-end test with a local SOCKS5 fixture. Set `BAGIT_TEST_TOR` to a Tor executable and run the same command to test using temporary onion services on the public Tor network. The test uses synthetic commits and an isolated Tor state directory.
