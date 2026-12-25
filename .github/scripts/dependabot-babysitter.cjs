// Merges safe Dependabot PRs, one per run, and reports the rest in a status issue.
// Local dry run: DRY_RUN=true GITHUB_REPOSITORY=owner/repo node .github/scripts/dependabot-babysitter.cjs
const { execFileSync } = require('node:child_process');

const REPO = process.env.GITHUB_REPOSITORY;
const DRY_RUN = process.env.DRY_RUN === 'true';
const OWNER = REPO.split('/')[0];
const REQUIRED_CHECK = 'ui-test';
const ALLOWED_FILES = new Set(['package.json', 'pnpm-lock.yaml']);
const STALE_CONFLICT_DAYS = 7;
const ISSUE_TITLE = 'Dependabot babysitter status';
const HUMAN_LABEL = 'needs-human';
const HOLD_LABEL = 'hold';

const gh = (args, env = {}) =>
  execFileSync('gh', args, {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    maxBuffer: 20 * 1024 * 1024,
  });
const json = (args) => JSON.parse(gh(args));
const act = (description, args, env) => {
  console.log(`${DRY_RUN ? '[dry run] ' : ''}${description}`);
  if (!DRY_RUN) gh(args, env);
};

// Returns why an update is too risky to merge unattended, or null.
function riskOf(pr) {
  if (
    pr.commits.some((c) => c.authors.some((a) => a.login !== 'dependabot[bot]'))
  ) {
    return 'has commits that are not from Dependabot';
  }
  const other = pr.files
    .map((f) => f.path)
    .filter((p) => !ALLOWED_FILES.has(p));
  if (other.length) return `changes ${other.join(', ')}`;

  const message = pr.commits
    .map((c) => `${c.messageHeadline}\n${c.messageBody}`)
    .join('\n');
  const versions = [
    ...message.matchAll(
      /\bfrom `?v?(\d+)\.(\d+)\.\d+\S*?`? to `?v?(\d+)\.(\d+)\.\d+/g,
    ),
  ];
  const table = [
    ...message.matchAll(
      /\| `v?(\d+)\.(\d+)\.\d+\S*?` \| `v?(\d+)\.(\d+)\.\d+/g,
    ),
  ];
  const bumps = [...versions, ...table];
  if (!bumps.length) return 'could not read the version change';
  if (message.includes('version-update:semver-major')) return 'major update';
  for (const [, fromMajor, fromMinor, toMajor, toMinor] of bumps) {
    if (fromMajor !== toMajor) return 'major update';
    if (fromMajor === '0' && fromMinor !== toMinor)
      return '0.x minor update (may break)';
  }
  return null;
}

const checkOf = (pr) =>
  pr.statusCheckRollup.filter((c) => c.name === REQUIRED_CHECK).at(-1);

function mainState() {
  const { check_runs: runs } = json([
    'api',
    `repos/${REPO}/commits/main/check-runs?check_name=${REQUIRED_CHECK}&filter=latest&per_page=100`,
  ]);
  if (!runs.length || runs.some((r) => r.status !== 'completed'))
    return 'pending';
  const latest = runs.sort((a, b) =>
    b.completed_at.localeCompare(a.completed_at),
  )[0];
  return latest.conclusion === 'success' ? 'green' : 'red';
}

function classify(pr) {
  if (pr.labels.some((l) => l.name === HOLD_LABEL))
    return ['held', `labelled ${HOLD_LABEL}`];
  const risk = riskOf(pr);
  if (risk) return ['human', risk];
  if (pr.mergeable === 'CONFLICTING') {
    const age =
      (Date.now() - Date.parse(pr.commits.at(-1).committedDate)) / 86400000;
    return age > STALE_CONFLICT_DAYS
      ? ['human', `conflicting, not rebased for ${Math.floor(age)} days`]
      : ['waiting', 'conflict, waiting for Dependabot to rebase'];
  }
  const check = checkOf(pr);
  if (!check || check.status !== 'COMPLETED')
    return ['waiting', 'checks running'];
  if (check.conclusion !== 'SUCCESS') {
    // One automatic re-run, because the browser tests can be flaky.
    const run = check.detailsUrl.match(/runs\/(\d+)/)?.[1];
    if (
      run &&
      json(['api', `repos/${REPO}/actions/runs/${run}`]).run_attempt === 1
    ) {
      try {
        act(`Re-running failed checks of #${pr.number}`, [
          'run',
          'rerun',
          run,
          '--failed',
          '-R',
          REPO,
        ]);
        return ['waiting', 'checks failed, re-running once'];
      } catch (error) {
        // GitHub refuses to re-run old runs, for example.
        console.log(`Could not re-run #${pr.number}: ${error.message}`);
      }
    }
    return ['human', `${REQUIRED_CHECK} fails`];
  }
  if (pr.mergeable !== 'MERGEABLE')
    return ['waiting', 'GitHub is computing mergeability'];
  return ['ready', 'safe to merge'];
}

function main() {
  const prs = json([
    'pr',
    'list',
    '-R',
    REPO,
    '--author',
    'app/dependabot',
    '--base',
    'main',
    '--limit',
    '50',
    '--json',
    'number',
  ])
    .map(({ number }) =>
      json([
        'pr',
        'view',
        String(number),
        '-R',
        REPO,
        '--json',
        'number,title,url,mergeable,labels,commits,files,headRefOid,statusCheckRollup',
      ]),
    )
    .sort((a, b) => a.number - b.number);

  const results = prs.map((pr) => {
    const [state, reason] = classify(pr);
    return { pr, state, reason };
  });

  const base = mainState();
  const next = results.find((r) => r.state === 'ready');
  if (next && base === 'green') {
    const { pr } = next;
    try {
      // The app token makes the push to main trigger CI and Release.
      act(
        `Merging #${pr.number} ${pr.title}`,
        [
          'pr',
          'merge',
          String(pr.number),
          '-R',
          REPO,
          '--squash',
          '--match-head-commit',
          pr.headRefOid,
        ],
        process.env.MERGE_TOKEN ? { GH_TOKEN: process.env.MERGE_TOKEN } : {},
      );
      next.state = 'merged';
      next.reason = DRY_RUN ? 'would be merged now' : 'merged in this run';
    } catch (error) {
      next.state = 'human';
      next.reason = `merge failed: ${
        String(error.stderr || error.message)
          .trim()
          .split('\n')[0]
      }`;
    }
  }

  report(results, base);
}

function report(results, base) {
  const sections = [
    ['human', 'Needs you'],
    ['merged', 'Merged'],
    ['ready', 'Queued to merge'],
    ['waiting', 'Waiting'],
    ['held', 'On hold'],
  ];
  const body = [
    `\`main\` is **${base}**${base === 'green' ? '' : ', so nothing gets merged'}.`,
    ...sections.flatMap(([state, heading]) => {
      const rows = results.filter((r) => r.state === state);
      return rows.length
        ? [
            `\n### ${heading}`,
            ...rows.map((r) => `- #${r.pr.number} ${r.reason}`),
          ]
        : [];
    }),
    `\nAdd the \`${HOLD_LABEL}\` label to a PR to keep the babysitter off it.`,
  ].join('\n');
  console.log(`\n${body}\n`);

  act(`Ensuring label ${HUMAN_LABEL}`, [
    'label',
    'create',
    HUMAN_LABEL,
    '-R',
    REPO,
    '--force',
    '--color',
    'D93F0B',
  ]);
  act(`Ensuring label ${HOLD_LABEL}`, [
    'label',
    'create',
    HOLD_LABEL,
    '-R',
    REPO,
    '--force',
    '--color',
    'FBCA04',
  ]);

  // Mention the owner once per PR, when it first needs a human.
  for (const { pr, state, reason } of results) {
    const labelled = pr.labels.some((l) => l.name === HUMAN_LABEL);
    if (state === 'human' && !labelled) {
      act(`Flagging #${pr.number}: ${reason}`, [
        'pr',
        'edit',
        String(pr.number),
        '-R',
        REPO,
        '--add-label',
        HUMAN_LABEL,
      ]);
      act(`Commenting on #${pr.number}`, [
        'pr',
        'comment',
        String(pr.number),
        '-R',
        REPO,
        '--body',
        `@${OWNER} this one needs you: ${reason}.`,
      ]);
    } else if (state !== 'human' && labelled) {
      act(`Unflagging #${pr.number}`, [
        'pr',
        'edit',
        String(pr.number),
        '-R',
        REPO,
        '--remove-label',
        HUMAN_LABEL,
      ]);
    }
  }

  const issue = json([
    'issue',
    'list',
    '-R',
    REPO,
    '--state',
    'open',
    '--search',
    `"${ISSUE_TITLE}" in:title`,
    '--json',
    'number,title,body',
  ]).find((i) => i.title === ISSUE_TITLE);
  if (!issue) {
    act('Creating status issue', [
      'issue',
      'create',
      '-R',
      REPO,
      '--title',
      ISSUE_TITLE,
      '--body',
      body,
    ]);
    return;
  }
  if (base === 'red' && !issue.body.includes('is **red**')) {
    act('Reporting red main', [
      'issue',
      'comment',
      String(issue.number),
      '-R',
      REPO,
      '--body',
      `@${OWNER} checks on \`main\` are failing. Merging is paused.`,
    ]);
  }
  act('Updating status issue', [
    'issue',
    'edit',
    String(issue.number),
    '-R',
    REPO,
    '--body',
    body,
  ]);
}

main();
