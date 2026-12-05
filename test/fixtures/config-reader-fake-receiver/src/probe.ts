type BrainEngine = { getConfig(key: string): Promise<string | null> };
type Engine = { getConfig(key: string): Promise<string | null> };

export async function reads(
  fakeReceiver: { getConfig(key: string): Promise<string | null> },
  engine: { getConfig(key: string): Promise<string | null> },
  tx: { getConfig(key: string): Promise<string | null> },
  typedBrain: BrainEngine,
  typedEngine: Engine,
): Promise<void> {
  await fakeReceiver.getConfig('fixture.fake_receiver');
  await engine.getConfig('fixture.param_engine');
  await tx.getConfig('fixture.param_tx');
  await typedBrain.getConfig('fixture.param_brain_engine');
  await typedEngine.getConfig('fixture.param_engine_type');
}
