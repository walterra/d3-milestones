module.exports = {
  transform: {
    '^.+\\.m?js$': require.resolve('babel-jest'),
  },
  // pnpm installs transitive deps under node_modules/.pnpm, so the ignore
  // pattern must allow d3 packages at both the hoisted and .pnpm paths.
  transformIgnorePatterns: [
    '/node_modules/(?!(\\.pnpm/)?(d3|d3-array|internmap|delaunator|robust-predicates))',
  ],
};
