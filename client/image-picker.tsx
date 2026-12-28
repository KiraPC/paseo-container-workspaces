import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { imageLabel } from "../shared/images";
import {
  buildImageOptions,
  type ImageOption,
  type ImageSuggestionInput,
} from "./image-options";

export interface ImagePickerProps {
  label: string;
  hint?: string;
  error?: string | null;
  /** Null or empty means the Default choice. */
  value: string | null;
  allowDefault?: boolean;
  defaultLabel?: string;
  defaultDescription?: string;
  suggestion?: ImageSuggestionInput | null;
  theme: PluginSurfaceProps["theme"];
  compact: boolean;
  disabled?: boolean;
  /** Settings-page rows have their own padding. */
  inset?: boolean;
  onChange(image: string | null): void;
}

const rowPadding = { paddingVertical: 14, paddingHorizontal: 16 };

export function ImagePicker(props: ImagePickerProps) {
  const {
    label,
    hint,
    error,
    value,
    allowDefault = true,
    defaultLabel = "Default",
    defaultDescription,
    suggestion,
    theme,
    compact,
    disabled = false,
    inset = true,
    onChange,
  } = props;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const normalizedValue = value?.trim() ? value.trim() : null;
  const options = buildImageOptions({
    query,
    suggestion,
    allowDefault,
    defaultLabel,
    defaultDescription,
  });
  const currentLabel = normalizedValue ? imageLabel(normalizedValue) : defaultLabel;
  const currentDescription = normalizedValue
    ? currentLabel !== normalizedValue
      ? normalizedValue
      : undefined
    : defaultDescription;
  const muted = { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 13 };
  const selectOption = (option: ImageOption) => {
    if (disabled) return;
    onChange(option.image);
    setOpen(false);
    setQuery("");
  };

  const list = (
    <View
      style={{
        gap: 4,
        marginTop: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 6,
        backgroundColor: theme.colors.surface0,
        padding: 4,
      }}
    >
      <TextInput
        accessibilityLabel={`Search ${label}`}
        placeholder="Search images or type an image name"
        placeholderTextColor={theme.colors.foregroundMuted}
        value={query}
        onChangeText={setQuery}
        editable={!disabled}
        style={{
          borderWidth: 1,
          borderColor: theme.colors.border,
          borderRadius: 6,
          paddingVertical: 7,
          paddingHorizontal: 9,
          color: theme.colors.foreground,
          backgroundColor: theme.colors.surface1,
          fontSize: theme.fontSize?.sm ?? 13,
        }}
      />
      {options.length === 0 ? (
        <Text style={{ ...muted, paddingVertical: 6, paddingHorizontal: 6 }}>
          No matching images.
        </Text>
      ) : (
        options.map((option) => {
          const selected = option.image === normalizedValue;
          return (
            <Pressable
              key={option.id}
              accessibilityRole="button"
              accessibilityLabel={option.label}
              disabled={disabled}
              onPress={() => selectOption(option)}
              style={{
                paddingVertical: 7,
                paddingHorizontal: 8,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: selected ? theme.colors.accent : "transparent",
                gap: 2,
              }}
            >
              <Text
                style={{
                  color: selected ? theme.colors.accent : theme.colors.foreground,
                  fontSize: theme.fontSize?.sm ?? 13,
                  fontWeight: selected ? "600" : "400",
                }}
              >
                {option.label}
              </Text>
              {option.description ? (
                <Text style={muted}>{option.description}</Text>
              ) : null}
            </Pressable>
          );
        })
      )}
    </View>
  );

  return (
    <View
      style={{
        ...(inset ? rowPadding : null),
        flexDirection: compact ? "column" : "row",
        alignItems: compact ? "stretch" : "center",
        gap: compact ? 10 : 16,
      }}
    >
      <View style={compact ? { gap: 4 } : { flex: 1, gap: 4 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14 }}>
          {label}
        </Text>
        {hint ? <Text style={muted}>{hint}</Text> : null}
        {error ? (
          <Text
            style={{
              color: theme.colors.statusDanger,
              fontSize: theme.fontSize?.sm ?? 13,
            }}
          >
            {error}
          </Text>
        ) : null}
      </View>
      <View style={{ width: compact ? "100%" : 280, gap: 4 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${label}: ${currentLabel}`}
          disabled={disabled}
          onPress={() => {
            if (disabled) return;
            setOpen((current) => !current);
          }}
          style={{
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: 6,
            paddingVertical: 7,
            paddingHorizontal: 9,
            backgroundColor: theme.colors.surface1,
            gap: 2,
            opacity: disabled ? 0.5 : 1,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 13 }}>
            {currentLabel}
          </Text>
          {currentDescription ? <Text style={muted}>{currentDescription}</Text> : null}
        </Pressable>
        {open ? list : null}
      </View>
    </View>
  );
}
