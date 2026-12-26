import { redirect } from "next/navigation";

export default function LegacyAiMcpRedirect() {
  redirect("/mcp-access");
}
