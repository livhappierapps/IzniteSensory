import { StyleSheet, Text, View } from "react-native";
import { Stack } from "expo-router";
import { colors, radius, space } from "@iznite-sensory/theme";
import { API_URL } from "../src/api";

// Phase 0 shell. Pink is always paired with turquoise (locked-pair rule).
export default function Home() {
  return (
    <View style={styles.root}>
      <Stack.Screen options={{ title: "AIs & Ears" }} />
      <View style={styles.ringOuter}>
        <View style={styles.ringInner} />
      </View>
      <Text style={styles.title}>AIs & Ears</Text>
      <Text style={styles.sub}>Phase 0 shell — voice loop arrives in Phase 1.</Text>
      <Text style={styles.api}>API: {API_URL}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: colors.background, padding: space.lg },
  ringOuter: {
    width: 160, height: 160, borderRadius: radius.pill, borderWidth: 6, borderColor: colors.turquoise,
    alignItems: "center", justifyContent: "center",
  },
  ringInner: { width: 112, height: 112, borderRadius: radius.pill, borderWidth: 5, borderColor: colors.neonPink },
  title: { color: colors.text, fontSize: 28, fontWeight: "700", marginTop: space.lg },
  sub: { color: colors.textMuted, fontSize: 14, marginTop: space.sm, textAlign: "center" },
  api: { color: colors.textMuted, fontSize: 12, marginTop: space.sm, textAlign: "center" },
});
