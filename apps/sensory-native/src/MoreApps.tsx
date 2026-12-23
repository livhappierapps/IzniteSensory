import { Linking, Pressable, StyleSheet, Text, View } from "react-native";
import { colors, radius, space } from "@iznite-sensory/theme";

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
  return (
    <View style={styles.card}>
      <Text style={styles.heading}>More from LivHappier Apps</Text>
      {APPS.map((app) => (
        <Pressable
          key={app.url}
          accessibilityRole="link"
          style={[styles.app, { borderColor: app.color }]}
          onPress={() => void Linking.openURL(app.url).catch(() => {})}
        >
          <Text style={[styles.name, { color: app.color }]}>{app.name}</Text>
          <Text style={styles.note}>{app.note}</Text>
        </Pressable>
      ))}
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
  note: { color: colors.textMuted, fontSize: 13 },
});
