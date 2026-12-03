# DogEar: ideas for later

Ideas, not promises. Keep this list current: change, merge or replace an item when a better idea comes up, and remove
it once it ships (its changelog line is then the record). Rough effort: S (an afternoon), M (a few days), L (more).

## Chapter editor: very short chapters (S)

- The editor refuses two chapters of a file at exactly the same start (the server's check in
  `BookService.Editing.cs`, and *Add chapter here* in `audiobooks.js`), but not one a fraction of a second away. Seen
  live in 0.6.0.0: two *Add chapter here* a moment apart left chapters under a second long, which the list shows as
  0:00. A chapter added just before the end of its file, or *Move start here* close to a neighbour's start, does the
  same.
- Refuse a chapter shorter than a minimum (say 2 s) in both places, saying which chapter it is too close to, or offer
  to move that chapter's start instead of adding another. Check only the chapters an edit adds or moves: a file whose
  own chapters (embedded or side-car) are already that short must still accept other edits.
