import { SettingsPhoneList } from "@/components/settings/settings-phone-nav";

/**
 * `/settings`: on a phone, the list of Settings pages (mobile step M7); from
 * `md` up it moves on to Profile, as it did since Step 9.1 (the side nav is
 * already there). It can't redirect on the server: the server doesn't know the
 * screen's width.
 */
export default function SettingsIndexPage() {
  return <SettingsPhoneList />;
}
