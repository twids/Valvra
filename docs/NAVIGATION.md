# Navigation, links and history

The main menu, group names, resource cards, breadcrumbs and back links use ordinary links. They support opening in a new tab, copying the link address and browser history. Mouse back/forward buttons use the same history as the browser's buttons.

| Address | View |
| --- | --- |
| `/resources` | Resource overview |
| `/resources/{resourceId}` | A resource |
| `/groups` | Resource group hierarchy |
| `/groups/{groupId}` | A group with resources and subgroups |
| `/groups/{groupId}/resources/{resourceId}` | A resource opened from the group view |
| `/licenses` | License overview |
| `/audit` | Audit log, for auditors |
| `/settings` | Settings, for authorized administrators |

`/` opens the resource overview. IDs remain stable when a resource or group is renamed. The longer resource address retains the group as a back link; the resource may be in a subgroup. Moving it outside this subtree can make that link unavailable. The standalone `/resources/{resourceId}` address follows the resource even after a move.

Direct links and reloads are handled by explicit server routes in both the production app and the synthetic demo. IIS needs no additional rule to rewrite UI addresses. Unknown API and static file addresses are not rewritten to the app's HTML page. The installation wizard retains its existing `/Setup` address.

## Filters and keyboard

On **Resources** or **My accounts**, press **Ctrl+K** (**⌘K** on Mac) to focus the main search field and select its text. The shortcut leaves dialogs and other input fields alone.

**Search the vault** finds resource names, account titles and license products. Enter a search term and press **Enter**. You can refine it in the results dialog. **Escape** closes the dialog and returns focus to the control that opened it. After you open a result, the browser's Back button restores the submitted term without running the search again. Editing the overview field clears the remembered term.

Opening an account or license in a resource shows only the selected entry, even if other titles match. Choose **Show all entries** to remove the selection or edit the search to filter the entire resource. If the entry has disappeared, Valvra reports that it is unavailable. Use **Copy password** on a readable account to copy directly from search.

Switch between **Cards** and **Compact list** beside **Filters and view**. Expand **Filters and view** to search resource names, choose a group, include or exclude its subgroups, or change the view and sort order. When you collapse the controls, the active filters stay visible. Select a filter to remove it, or expand the controls and choose **Clear filters** to remove them all. Your layout and sort order stay in place.

Use **Resources** and **My accounts** by the search field to switch views. **My accounts** lists account titles and resource paths in pages of 50. Listing accounts never reveals a password. Enter part of an account title and press **Enter** to search across all pages. **Clear search** returns to the full list. After opening an account, use **← My accounts** or the browser's Back button to return to the same search and page.

On a resource you manage, **Permissions** on the card opens access management directly. For an inherited grant or owner, **Manage in** opens the source group when you can manage it. Back returns to the original permissions dialog. Grant rows show scheduled, active, or expired validity. In **Grant access**, temporary read access fixes the permission level until you switch back. Switching back restores your earlier selection, including custom permissions. When editing an existing temporary grant, choose a permission level explicitly before removing its end date.

In **License overview**, search by product, vendor, purchase reference or any part of the displayed resource path, including visible parent groups. Open the resource and use **← License overview** to return with the same search, sort order and filter. The four filter buttons count licenses that match the search. A single license can belong to several filters. For example, a license with all seats assigned also counts towards **With assigned seats**. The heading above the results shows assigned seats for the visible licenses. **Clear filters** clears the search and selects **All licenses** while keeping the sort order.

## Creating and removing entries

A resource group can contain subgroups and resources. A resource holds accounts and licenses. **My accounts** and **License overview** show the same records across resources. The path identifies where each record belongs.

- On a resource, choose **+ Add account** or **+ Add license**. Check the destination in the form. Saving credentials changes only the vault record. **License overview** also lets you choose a destination when adding a license.
- When a filter or previous selection could hide the new entry, the saved record opens by ID. Choose **Show all entries** on the resource, or **Back to filtered licenses** when you started from a filtered overview. No password or license key is revealed.
- Under **More actions**, choose **Delete** to move an account or license to its resource's recycle bin. With the required rights, open **Resource actions → Recycle bin** to restore it. **License overview** also offers a license recycle bin.
- Removing an empty group or resource is permanent. Move children before removing a group. A resource with retained history must remain in place, even when all entries are in the recycle bin. Deleting an empty resource opened from a group returns you to that group.

When you create a resource from a group, the new resource opens in the selected destination group. If creation succeeds and the list cannot be refreshed, use **Retry** to load the list again. This leaves the saved resource in place and sends no further creation request.

## Returning to a list

Resource search, group filters, subgroup selection, license filters and audit filters, including page position, are retained in page memory. Back/Forward restores the filters for the current history entry. Reloading or opening a new tab opens the correct view with default filters; filters are not shared with a colleague through the link.

When navigating within the app or through history, focus moves to the new view's main heading. The initial page load retains the normal tab order, with **Skip to main content** as the first link.

## Permissions and sensitive information

An address never grants permission. The production app requires Windows sign-in for direct links too. The client selects only from metadata released by the server to the current user, and the server checks permissions for every content request. Invalid, deleted and unauthorized targets show the same message without fetching their content. The public demo opens only its fixed samples.

URLs contain the view and IDs, never secret values, names, search text or edit drafts. `history.state` contains only a random key to filters held in page memory. Secrets and form drafts are not included in these filter copies.

Dialogs for viewing, editing, permissions and history are temporary actions within the current view. Navigation closes the dialog and clears its fields. Forward shows the view again without opening the dialog, restoring an edit draft or making a new reveal request. Late responses from the view that was left must not add content to the new view.

Reloading can cancel an ongoing server request. Cancellation before preparation of an integrity checkpoint rolls back the database change. Once preparation begins, the server completes the already verified commit phase with an internal 30-second time limit, even if the client disconnects. An audit record may then remain in the signed outbox until the next delivery. Storage failures, uncertain commits and tampered data still follow the existing rules for denying access and requiring verified recovery.
