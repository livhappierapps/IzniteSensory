import { useState } from "react";
import { Linking, Pressable, StyleSheet, Text, View } from "react-native";
import { colors, radius, space } from "@iznite-sensory/theme";
import { openLink } from "./buttons";

const APPS = [
  {
    name: "Iznite Machina",
    note: "Formerly The Memory Machine. Your AI conversations, searchable and kept.",
    url: "https://livhappierapps.com/apps/thememorymachine",
    color: colors.neonPink,
  },
  {
    name: "MiddleMAIn",
    note: "An AI development bridge in your pocket.",
    url: "https://livhappierapps.com/apps/middlemain",
    color: colors.turquoise,
  },
];

export function MoreApps() {
  const [error, setError] = useState<string | null>(null);

  const open = async (url: string) => {
    setError(null);
    setError(await openLink(url, (target) => Linking.openURL(target)));
  };

  return (
    <View style={styles.card}>
      <Text style={styles.heading}>More from LivHappier Apps</Text>
      {APPS.map((app) => (
        <Pressable
          key={app.url}
          accessibilityRole="link"
          style={[styles.app, { borderColor: app.color }]}
          onPress={() => void open(app.url)}
        >
          <Text style={[styles.name, { color: app.color }]}>{app.name}</Text>
          <Text style={styles.note}>{app.note}</Text>
        </Pressable>
      ))}
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.gold,
    padding: space.md,
    gap: space.sm,
  },
  heading: { color: colors.gold, fontSize: 14, fontWeight: "700" },
  app: { borderWidth: 1, borderRadius: radius.sm, padding: space.md, gap: space.xs },
  name: { fontSize: 16, fontWeight: "700" },
  error: { color: colors.gold, fontSize: 13 },
  note: { color: colors.textMuted, fontSize: 13 },
});
