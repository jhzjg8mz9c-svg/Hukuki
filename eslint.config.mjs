import firebaseRulesPlugin from '@firebase/eslint-plugin-security-rules';

const rec = firebaseRulesPlugin.configs?.['flat/recommended'];
const rulesConfigs = Array.isArray(rec) ? rec : rec ? [rec] : [];

export default [
  {
    ignores: ['dist/**/*', 'node_modules/**/*', 'src/**/*', 'server.ts'],
  },
  ...rulesConfigs,
];
