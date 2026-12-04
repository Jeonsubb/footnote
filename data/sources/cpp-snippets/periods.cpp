// 신호등 주기 예제: 모든 신호등이 처음 상태로 함께 돌아오는 시각은 주기들의 최소공배수다.
#include <iostream>
#include <vector>

long long lcm_all(const std::vector<long long>& xs);

int main() {
    std::vector<long long> periods = {4, 6, 10};
    std::cout << lcm_all(periods) << '\n'; // 60
    return 0;
}
