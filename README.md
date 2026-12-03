# BaGIT

<img src="ui/brand.png" alt="BaGIT bitten bagel logo" width="230">

BaGIT is a decentralized Git application that publishes and replicates repositories over Tor onion services. A contributor can publish a branch, open a pull request, and review it while offline. Once peers synchronize, any peer with a complete copy can serve the Git history and discussion. The repository owner signs updates to `main` with a key created on their computer.

## Install the desktop preview

Get the matching installer from [GitHub Releases](https://github.com/ReisenBagels/BaGIT/releases). Windows builds are available for x64 and ARM64. macOS builds are available for Intel (`x64`) and Apple Silicon (`arm64`). On macOS, mount the DMG and move BaGIT to Applications. Git and Tor are separate prerequisites. The preview installers are unsigned on Windows and ad-hoc signed without notarization on macOS.

On Windows, run `bagit.cmd` from the installation folder, usually `%LOCALAPPDATA%\Programs\BaGIT\bagit.cmd`. On macOS, run `/Applications/BaGIT.app/Contents/Resources/app/packaging/cli/bagit`. Add its containing directory to your `PATH` if you prefer to use the short command below.

```text
bagit daemon start
bagit daemon status
bagit daemon url
bagit daemon stop
```

Open the printed loopback URL in your browser, or open the desktop app to attach to the same daemon. The daemon runs under your user account and can keep seeding without a desktop window. Its settings and repositories are the same ones the desktop app uses. On Windows, use `bagit.cmd` wherever your shell requires the extension.

## Get the source over BaGIT

Paste the share code below into **Join repository**, then sync from the listed onion peer. The source is available while that peer is online.

```text
bagit1.eyJub25jZSI6Inh5NHRnUGswSUVzSS1oRk5NWlVrclEiLCJvd25lciI6Ik1Db3dCUVlESzJWd0F5RUExNF9PQW5jcXZlaXZNeHNneTRsMFM4YlRYUFhwN3hzcDRzdlZLSnBNTFlVIiwicGVlcnMiOlsianI0dXFvNmp4MmZpMnhsaWZwdDdwNG41a2g1a2NqZ3ZiZ2d4NnZkc2R4bXEycXM2cXlzY2dyYWQub25pb24iXX0
```

## Open the workspace

With Git and Node.js installed, run `npm ci` and then `npm run ui` in this checkout. Open `http://127.0.0.1:8788`. The workspace shares the CLI's local repository state. Use **New repository** to create a repository identity or **Join repository** to paste a share code. The **Network** page shows the Tor SOCKS port and the onion service configuration for serving peers.

Open a repository to publish a branch from an existing Git folder, clone a verified local copy, or browse pull requests and review their changes. Use **Peers** to save an onion address, sync a copy, or start serving. Git merges run in a local Git working copy. Use **Record merge** in the workspace to publish the resulting commit.

The workspace listens only on `127.0.0.1`. Point your Tor onion service at the separate peer port shown in **Network**. The default peer port is `8787` and can be changed with `BAGIT_PEER_PORT`. Keep the workspace running while serving through it. Creating repositories and reviewing local copies work while Tor is offline.

## Run the desktop wrapper

With Git and Node.js 22.12 or newer on Windows or macOS, run these commands in the BaGIT checkout. The first desktop launch downloads the pinned Electron runtime. The CLI and browser workspace can still run without Electron.

```text
npm ci
npm --prefix desktop ci
npm run desktop
```

The tray menu opens the workspace, hides its window, pauses background activity, or quits BaGIT. By default, closing the window releases it while the peer service keeps running. **Desktop settings** can make closing quit instead. **Quit BaGIT** stops the workspace, seed server, scheduled sync, and any Tor process that BaGIT started. Your independently running Tor daemon remains active.

In **Peers**, select which repositories to seed. Choices persist between launches. **Desktop settings** limits the combined upload rate and peer connections, controls optional scheduled sync, and can pause background activity on battery. Desktop alerts report incoming review activity and managed Tor outages. The **Activity log** keeps the latest 150 local entries and omits comment text and peer addresses.

External Tor is the default. To let BaGIT run Tor, select **Run Tor with BaGIT** and choose the absolute path to an installed `tor` or `tor.exe`. Managed mode creates its own Tor profile and onion address. Leave BaGIT running for peers to reach that address. The source checkout supplies the wrapper and requires the runtime dependencies above.

## Set up a peer

Install Git, Node.js 18.18 or newer, and a Tor daemon. Run `npm ci` in the checkout to install the Tor address checksum dependency. Add the BaGIT directory to `PATH` so Git can find the remote helper. In PowerShell, run these commands from the BaGIT directory before switching to your working repository.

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

Run `npm ci` and `node --test` for the end-to-end test with a local SOCKS5 fixture. Set `BAGIT_TEST_TOR` to a Tor executable and run the same command to test using temporary onion services on the public Tor network. The test uses synthetic commits and an isolated Tor state directory.
