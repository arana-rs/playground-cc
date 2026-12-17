struct Point {
  int x;
  int y;
};
int main(void) {
  struct Point p = (struct Point){1, 2};
  return p.x;
}
