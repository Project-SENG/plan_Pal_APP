/**
 * Jest configuration for native unit and navigation tests (DC-035).
 * Every suite runs once with the iOS preset and once with the Android preset.
 */
const shared = {
  roots: ['<rootDir>/src'],
  // Shared pure TypeScript from apps/web (DC-062) is transformed here, so its helpers must resolve from this app's modules.
  modulePaths: ['<rootDir>/node_modules'],
  testMatch: ['**/__tests__/**/*.test.ts?(x)'],
  setupFilesAfterEnv: ['<rootDir>/jest.setup.ts'],
};

module.exports = {
  projects: [
    { ...shared, preset: 'jest-expo/ios', displayName: { name: 'ios', color: 'blue' } },
    { ...shared, preset: 'jest-expo/android', displayName: { name: 'android', color: 'green' } },
  ],
};
