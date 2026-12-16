export const runtime = {
  name: "workerd",
  // Workers see the public URL in `request.url`, so they need no setting.
  publicOrigin: null as string | null,
};
