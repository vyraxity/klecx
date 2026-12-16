import type { Metadata } from "next";
import { ReactNode } from "react";
import { getTranslations } from "next-intl/server";
import { isFeatureOn } from "@/server/flags";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Metadata");
  const tChat = await getTranslations("Chat");
  return {
    title: tChat("newChat"),
    // Text-only launch: no "visuals" while image generation is off.
    description: t((await isFeatureOn("imageGeneration")) ? "description" : "descriptionTextOnly"),
  };
}

const layout = ({ children }: { children: ReactNode }) => {
  return <>{children}</>;
};

export default layout;
