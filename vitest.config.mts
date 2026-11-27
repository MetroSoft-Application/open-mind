/**
 * @fileoverview Vitest の実行環境とテストファイルの対象範囲を設定する。
 * 対象は Node 環境で実行できる単体テスト（test/*.test.ts）のみとし、VS Code が必要な統合テスト（test/integration）は含めない。
 */
import { defineConfig } from 'vitest/config';

/**
 * Node 環境で test/ 直下の単体テストを実行する設定。
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts']
  }
});
