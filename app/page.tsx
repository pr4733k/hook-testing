import HookCutter from "./hook-cutter-client";

export const dynamic = "force-dynamic";

export default function Home() {
  return <HookCutter configured={Boolean(process.env.OPENROUTER_API_KEY?.trim())} />;
}
