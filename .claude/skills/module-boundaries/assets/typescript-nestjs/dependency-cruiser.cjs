/** 放在项目根 .dependency-cruiser.cjs。约定：src 下每个一级目录是一个业务模块（NestJS Module）。
 *  package.json scripts:
 *    "arch": "depcruise src --config .dependency-cruiser.cjs --ignore-known"
 *    "arch:baseline": "depcruise src --config .dependency-cruiser.cjs --output-type baseline > .dependency-cruiser-known-violations.json"
 *  先跑 arch:baseline 冻结存量违规并提交；之后只有新增违规才会失败。治理一处，重新生成 baseline。 */
module.exports = {
  forbidden: [
    { name: 'no-circular', severity: 'error', comment: '模块/文件之间不得有环',
      from: {}, to: { circular: true } },
    { name: 'cross-module-only-via-public-api', severity: 'error',
      comment: '跨模块只能经对方的 index.ts 或 api/ 访问；shared 除外',
      from: { path: '^src/([^/]+)/' },
      to: { path: '^src/([^/]+)/',
            pathNot: ['^src/$1/', '^src/shared/', '^src/[^/]+/(index\\.[jt]s|api/.+)$'] } },
    { name: 'domain-must-be-framework-free', severity: 'error',
      comment: 'domain 目录不得依赖 Nest/Express/ORM',
      from: { path: '^src/[^/]+/domain/' },
      to: { path: 'node_modules/(@nestjs|express|typeorm|@prisma|prisma|mongoose)' } },
    { name: 'no-prod-to-test', severity: 'error',
      from: { pathNot: '\\.(spec|test)\\.[jt]sx?$|^test/' },
      to: { path: '\\.(spec|test)\\.[jt]sx?$' } },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '(^|/)(dist|coverage)/' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.json' },
    enhancedResolveOptions: { exportsFields: ['exports'], conditionNames: ['import', 'require', 'node', 'default'] },
  },
};
