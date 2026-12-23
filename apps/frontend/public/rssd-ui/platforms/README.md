# Platform marks

Small marks the Center draws beside a platform's name.

- `discourse.svg`: the Center's own file.
- The PNG files are the source icons of [NewsNow](https://github.com/ourongxing/newsnow) (`public/icons/`,
  MIT licence), the project the hot board reads. Each shows the logo of the site it names. The logos belong
  to their owners and are used only to say which site a list or a set of terms comes from.

A platform without a file here gets a one-letter tile (`PlatformMark` in
`apps/frontend/src/components/rssd/view/center/preview/PreviewIcons.tsx`); add its id to `PLATFORM_MARKS`
there when a file is added.
