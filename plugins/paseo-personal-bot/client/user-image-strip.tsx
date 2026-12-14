import { type PluginScreenProps, useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { memo, useEffect, useState } from "react";
import { Image, Pressable, Text, View } from "react-native";
import type { UserMessageImageRef } from "../shared/activity-summary";
import { readFilePreviewRpc } from "../shared/contracts";

type PluginTheme = PluginScreenProps["theme"];

const IMAGE_THUMB_CACHE = new Map<string, string>();
const MAX_IMAGE_THUMB_CACHE = 48;

function setCachedThumb(key: string, dataUrl: string): void {
  if (IMAGE_THUMB_CACHE.has(key)) {
    IMAGE_THUMB_CACHE.delete(key);
  }
  IMAGE_THUMB_CACHE.set(key, dataUrl);
  while (IMAGE_THUMB_CACHE.size > MAX_IMAGE_THUMB_CACHE) {
    const first = IMAGE_THUMB_CACHE.keys().next().value;
    if (!first) break;
    IMAGE_THUMB_CACHE.delete(first);
  }
}

export interface PendingPreviewImage {
  id: string;
  name: string;
  previewUri: string;
}

const RemoteUserImageThumb = memo(function RemoteUserImageThumb({
  img,
  theme,
  onOpenImagePath,
}: {
  img: UserMessageImageRef;
  theme: PluginTheme;
  onOpenImagePath?: (path: string) => void;
}) {
  const readPreview = useRpc(readFilePreviewRpc);
  const [uri, setUri] = useState<string | null>(() => IMAGE_THUMB_CACHE.get(img.path) ?? null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const cached = IMAGE_THUMB_CACHE.get(img.path);
    if (cached) {
      setUri(cached);
      setFailed(false);
      return;
    }
    let cancelled = false;
    void readPreview({ path: img.path })
      .then((res) => {
        if (cancelled) return;
        if (res.ok && res.imageDataUrl) {
          setCachedThumb(img.path, res.imageDataUrl);
          setUri(res.imageDataUrl);
        } else {
          setFailed(true);
        }
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [img.path, readPreview]);

  return (
    <Pressable
      onPress={() => onOpenImagePath?.(img.path)}
      style={({ pressed }) => ({
        width: 84,
        height: 84,
        borderRadius: 10,
        overflow: "hidden",
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        alignItems: "center",
        justifyContent: "center",
        opacity: pressed ? 0.85 : 1,
      })}
    >
      {uri ? (
        <Image
          source={{ uri }}
          resizeMode="cover"
          style={{ width: 84, height: 84 }}
        />
      ) : (
        <View style={{ alignItems: "center", justifyContent: "center", padding: 6, gap: 4 }}>
          <Icon
            name={failed ? "ImageOff" : "Image"}
            size={18}
            color={theme.colors.foregroundMuted}
          />
          <Text
            numberOfLines={1}
            style={{ color: theme.colors.foregroundMuted, fontSize: 10, maxWidth: 70 }}
          >
            {img.fileName || "image"}
          </Text>
        </View>
      )}
    </Pressable>
  );
});

export const UserMessageImageStrip = memo(function UserMessageImageStrip({
  images,
  pendingImages,
  theme,
  onOpenImagePath,
}: {
  images?: readonly UserMessageImageRef[];
  pendingImages?: readonly PendingPreviewImage[];
  theme: PluginTheme;
  onOpenImagePath?: (path: string) => void;
}) {
  const hasPersisted = Boolean(images && images.length > 0);
  const hasPending = Boolean(pendingImages && pendingImages.length > 0);
  if (!hasPersisted && !hasPending) return null;

  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        gap: 6,
        marginBottom: 6,
      }}
    >
      {(images ?? []).map((img) => (
        <RemoteUserImageThumb
          key={img.id || img.path}
          img={img}
          theme={theme}
          onOpenImagePath={onOpenImagePath}
        />
      ))}
      {!hasPersisted
        ? (pendingImages ?? []).map((p) => (
            <View
              key={p.id}
              style={{
                width: 84,
                height: 84,
                borderRadius: 10,
                overflow: "hidden",
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              }}
            >
              <Image
                source={{ uri: p.previewUri }}
                resizeMode="cover"
                style={{ width: 84, height: 84 }}
              />
            </View>
          ))
        : null}
    </View>
  );
});
